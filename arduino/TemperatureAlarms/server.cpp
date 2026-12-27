#include "server.h"

#include <ESP8266HTTPClient.h>

#include "config.h"
#include "roots.h"

// SERVER_URL without a trailing slash, read once.
static String baseUrl;

// Over https:// the server's certificate must chain to a Let's Encrypt root and name SERVER_URL's
// host, as a browser checks it (docs/adr/0001), before the token is sent. Any key or certificate
// the server is given later passes, so no server-side change ever needs a reflash. Parsed once.
static BearSSL::X509List trustedRoots;
static size_t rootsLoaded = 0;

// Certificates have validity dates and the board has no clock. It takes the time from the server's
// own `Date` header, so the Devices' network needs no time server: a GET of /api/health, with no
// token, over TLS it does not check (it has no clock to check with yet). A false time could let an
// expired certificate for SERVER_URL's host pass, which still needs the key behind it, or make the
// good certificate look expired, which stops every report: so a failed request makes the board ask
// again (clockDoubted). After that first answer the clock is kept right by the Date of checked answers
// (serverHeard); the unchecked GET is only for a board that has had none for 12 hours. millis()
// carries the time in between.
static const unsigned long CLOCK_REFRESH_MS = 12 * 60 * 60 * 1000UL;
// A checked answer's Date is taken once the clock is this old, well before the unchecked GET is due.
static const unsigned long CLOCK_TAKE_MS = CLOCK_REFRESH_MS / 2;
// The least time between two unchecked GETs made because requests fail: a server that is down costs
// one more failed connect in two minutes, and a wrong time lasts no longer than that.
static const unsigned long CLOCK_DOUBT_MS = 2 * 60 * 1000UL;
static time_t clockBase = 0;  // seconds since 1970 at clockTakenAt; 0 until the server first answers
static unsigned long clockTakenAt = 0;
static bool clockDoubted = false;
static unsigned long clockAskedAt = 0;  // the last unchecked GET, answered or not

static unsigned long lastHeardAt = 0;  // 0 until the server first answers: silence counts from boot
static char tlsError[80] = "";

// Days from 1970-01-01 to a civil date (Howard Hinnant's days_from_civil), so no time zone is involved.
static long daysFromCivil(int y, unsigned m, unsigned d) {
  y -= m <= 2;
  const long era = (y >= 0 ? y : y - 399) / 400;
  const unsigned yoe = (unsigned)(y - era * 400);
  const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + (long)doe - 719468;
}

// An HTTP date, `Tue, 06 Oct 2026 19:16:39 GMT`, as seconds since 1970; 0 if it is not one.
static time_t parseHttpDate(const String& date) {
  static const char MONTHS[] = "JanFebMarAprMayJunJulAugSepOctNovDec";
  char month[4] = {0};
  int day, year, hour, minute, second;
  if (sscanf(date.c_str(), "%*3s, %d %3s %d %d:%d:%d", &day, month, &year, &hour, &minute, &second) != 6) return 0;
  const char* found = strstr(MONTHS, month);
  if (found == nullptr || strlen(month) != 3 || (found - MONTHS) % 3 != 0) return 0;
  if (year < 2026 || year > 2099 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 ||
      second < 0 || second > 60) {
    return 0;
  }
  const unsigned m = (unsigned)((found - MONTHS) / 3 + 1);
  // In 64 bits: the seconds pass what a 32-bit long holds in January 2038.
  return (time_t)(daysFromCivil(year, m, (unsigned)day) * 86400LL + hour * 3600L + minute * 60L + second);
}

// Sets the clock from a Date header; one that is not a date changes nothing.
static void takeClock(const String& date) {
  const time_t now = parseHttpDate(date);
  if (now == 0) return;
  clockBase = now;
  clockTakenAt = millis();
  clockDoubted = false;
}

// The time now, from the server's clock; 0 when the server has not answered yet.
static time_t serverTime() {
  if (clockBase == 0 || millis() - clockTakenAt >= CLOCK_REFRESH_MS ||
      (clockDoubted && millis() - clockAskedAt >= CLOCK_DOUBT_MS)) {
    clockAskedAt = millis();
    BearSSL::WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.setTimeout(SERVER_TIMEOUT_MS);
    const char* wanted[] = {"Date"};
    if (http.begin(client, serverUrl("/api/health"))) {
      http.collectHeaders(wanted, 1);
      if (http.GET() > 0) takeClock(http.header("Date"));
      http.end();
    }
  }
  return clockBase == 0 ? 0 : clockBase + (time_t)((millis() - clockTakenAt) / 1000);
}

void serverBegin() {
  baseUrl = SERVER_URL;
  if (baseUrl.endsWith("/")) baseUrl.remove(baseUrl.length() - 1);  // forgive the common typo
  if (!serverUsesTls()) return;
  // Each PEM is copied out of flash only while it is parsed; the list keeps the decoded roots.
  for (size_t i = 0; i < LETS_ENCRYPT_ROOT_COUNT; i++) {
    String pem = FPSTR(LETS_ENCRYPT_ROOTS[i]);
    if (trustedRoots.append(pem.c_str())) rootsLoaded++;
  }
  Serial.print(F("server: https, "));
  Serial.print(rootsLoaded);
  Serial.println(F(" roots, time from the server"));
}

String serverUrl(const char* path) {
  return baseUrl + path;
}

bool serverUsesTls() {
  // In any case: HTTPClient takes HTTPS:// as https too, and would send the token to port 443 in clear.
  return strncasecmp(baseUrl.c_str(), "https://", 8) == 0;
}

const __FlashStringHelper* serverSecure(BearSSL::WiFiClientSecure& client) {
  // Fail closed: without the roots or the time the certificate cannot be checked, and an unchecked
  // server could be anyone answering for the name.
  if (rootsLoaded == 0) return F("no trusted roots loaded");
  const time_t now = serverTime();
  if (now == 0) return F("no time from the server yet");
  // Only a server whose certificate chains to a root, for SERVER_URL's host, completes the handshake;
  // a spoofed DNS answer or a rogue access point fails there, before a request and its token go out.
  // The default 16 KB receive buffer stays: a smaller one only works when the server negotiates
  // MFLN, which nginx does not, and the heap has room.
  client.setTrustAnchors(&trustedRoots);
  client.setX509Time(now);
  return nullptr;
}

void serverHeard(const String& date) {
  lastHeardAt = millis();
  clockDoubted = false;
  if (serverUsesTls() && millis() - clockTakenAt >= CLOCK_TAKE_MS) takeClock(date);
}

void serverNotHeard() {
  clockDoubted = serverUsesTls();
}

unsigned long serverSilentMs() {
  return millis() - lastHeardAt;
}

const char* serverTlsError() {
  return tlsError;
}

void serverNoteTlsError(BearSSL::WiFiClientSecure& client) {
  if (client.getLastSSLError(tlsError, sizeof(tlsError)) == 0) tlsError[0] = '\0';
}

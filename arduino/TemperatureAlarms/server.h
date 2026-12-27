// Server: where SERVER_URL points, and a TLS client that trusts only a real certificate for it.
// Shared by the reporter (Readings) and the updater (firmware), so both send the Device token
// only to the same, checked server.
#pragma once

#include <Arduino.h>
#include <WiFiClientSecure.h>

// How long any request to the server may wait for an answer.
static const unsigned long SERVER_TIMEOUT_MS = 10 * 1000UL;

// Reads SERVER_URL once; over https:// also loads Let's Encrypt's roots (roots.cpp).
void serverBegin();

// SERVER_URL without a trailing slash, followed by `path` (which starts with '/').
String serverUrl(const char* path);

// True when SERVER_URL is https://.
bool serverUsesTls();

// Sets `client` to accept only a certificate that chains to a Let's Encrypt root and names
// SERVER_URL's host, at the current time. Returns nullptr when ready, otherwise why not (no roots,
// or no time from the server yet), in which case nothing may be sent.
const __FlashStringHelper* serverSecure(BearSSL::WiFiClientSecure& client);

// The server answered a request, whatever the status. `date` is the answer's Date header, or "" when
// it was not read: over https:// it comes from a checked server, so it keeps the board's clock right.
void serverHeard(const String& date);

// A request got no HTTP answer at all. Over https:// the cause may be a wrong clock, which makes a good
// certificate look expired, so the time is asked for again before a later request.
void serverNotHeard();

// Milliseconds since the server last answered, or since boot when it has not yet. A board that can
// reach the server but is refused (401, 404, 503) is heard: only silence counts.
unsigned long serverSilentMs();

// Why the last https:// request's TLS failed ("Certificate is expired or not yet valid."), or "".
const char* serverTlsError();
void serverNoteTlsError(BearSSL::WiFiClientSecure& client);

// Calls `request(client)` with a client for SERVER_URL: one checked by serverSecure() over https://,
// a plain one otherwise. Returns nullptr once it has run, or serverSecure()'s reason when it could not
// run, in which case nothing (no token) was sent.
//
// Whoever makes the request then says how it ended, with serverHeard() or serverNotHeard().
template <typename Request>
const __FlashStringHelper* serverRequest(Request request) {
  if (!serverUsesTls()) {
    WiFiClient client;
    request(client);
    return nullptr;
  }
  BearSSL::WiFiClientSecure client;
  const __FlashStringHelper* problem = serverSecure(client);
  if (problem == nullptr) {
    request(client);
    serverNoteTlsError(client);
  }
  return problem;
}

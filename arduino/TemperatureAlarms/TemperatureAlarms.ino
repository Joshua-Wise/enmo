// Temperature Alarms Device firmware: a NodeMCU (ESP8266) with a DHT11, DHT22 or SHT31 (config.h,
// SENSOR_TYPE) posts one Reading per Report interval to the backend with the Device token.
//
// Copy config.example.h to config.h before compiling. Each module has one job:
//   network.*  connect to WiFi, fall back to a second network (also when the server cannot be
//              reached over the first), reconnect in the loop, know the Device hostname
//   sensor.*   read the sensor, once more on a failed read, and skip bad samples
//   reporter.* build the JSON Reading (or a fault report, when the sensor did not answer) and POST
//              it, logging the HTTP status
//   server.*   where SERVER_URL is, and a TLS client that checks its certificate (roots.*)
//   updater.*  check at boot and hourly for a newer signed build and install it (over the air)

#include <algorithm>

#include "config.h"
#include "network.h"
#include "reporter.h"
#include "sensor.h"
#include "server.h"
#include "updater.h"

static_assert(REPORT_INTERVAL_SECONDS >= 2, "The DHT sensors cannot be read more often than every 2 seconds");

static const unsigned long REPORT_INTERVAL_MS = REPORT_INTERVAL_SECONDS * 1000UL;

// With no answer of any kind from the server for an hour (room for twelve reports at least), the board
// restarts: WiFi that says it is up and passes nothing, or memory too broken up for a TLS session, ends
// no other way, and the board is in a locked closet. A server that is down costs one restart an hour.
static const unsigned long RESTART_AFTER_MS = std::max(60 * 60 * 1000UL, 12 * REPORT_INTERVAL_MS);

static bool sensorStarted = false;

// millis() of the last report attempt; until the first one, a Reading is due as soon as WiFi is up.
static bool attemptedOnce = false;
static unsigned long lastAttemptAt = 0;

static bool reportDue() {
  // Unsigned elapsed time is right at any age, across millis() wrapping after 49 days and after
  // an outage of any length. A deadline compared by signed difference stalls once 24.8 days pass.
  return !attemptedOnce || millis() - lastAttemptAt >= REPORT_INTERVAL_MS;
}

void setup() {
  Serial.begin(115200);
  Serial.println();
  Serial.println(F("Temperature Alarms Device"));
  networkBegin();
  serverBegin();
  reporterBegin();
  updaterBegin();
}

void loop() {
  if (serverSilentMs() >= RESTART_AFTER_MS) {
    Serial.println(F("restart: no answer from the server for an hour"));
    Serial.flush();
    ESP.restart();
  }
  if (!networkEnsureConnected()) {
    delay(100);
    return;
  }
  updaterLoop();
  // Only after the first update check, so a build that crashes on its sensor can still be replaced.
  if (!sensorStarted) {
    sensorStarted = true;
    sensorBegin();
  }
  if (!reportDue()) return;
  // One attempt per interval. A failed read or POST waits for the next interval; nothing retries.
  attemptedOnce = true;
  lastAttemptAt = millis();

  Sample sample;
  // A sensor that does not answer is still reported, so the server can tell it from a silent board.
  if (sensorRead(sample)) reportReading(deviceHostname(), sample);
  else reportFault(deviceHostname());
}

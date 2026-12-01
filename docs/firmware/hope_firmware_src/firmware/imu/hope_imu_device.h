#ifndef HOPE_IMU_DEVICE_H
#define HOPE_IMU_DEVICE_H

#include "hope_imu.h"

/* Platform binding is separate from the portable acquisition engine. read/write
 * must serialize access to the real sensor. send_frames must reserve enough
 * UART queue space before writing and return0 if any frame cannot be queued. */
struct hope_imu_port {
    void *user;
    int (*read)(void *user, uint8_t reg, uint8_t *bytes, unsigned count);
    int (*write)(void *user, uint8_t reg, uint8_t value);
    uint32_t (*millis)(void *user);
    int (*send_frames)(void *user, const uint8_t *frames, unsigned count);
};

struct hope_imu_device {
    struct hope_imu_parser parser;
    struct hope_imu_metadata metadata;
    uint32_t started_ms;
    uint8_t saved[13];
    uint8_t have_snapshot;
    uint8_t active;
    uint8_t ready;
    uint8_t metadata_sent;
    uint8_t restore_pending;
};

void hope_imu_device_init(struct hope_imu_device *device);
/* Caller must first acquire exclusive ownership from the normal vendor sensor
 * workers and retain it until stop returns1. No external sensor reset allowed. */
int hope_imu_device_start(struct hope_imu_device *device,
                          const struct hope_imu_port *port);
int hope_imu_device_poll(struct hope_imu_device *device,
                         const struct hope_imu_port *port);
int hope_imu_device_stop(struct hope_imu_device *device,
                         const struct hope_imu_port *port);

#endif

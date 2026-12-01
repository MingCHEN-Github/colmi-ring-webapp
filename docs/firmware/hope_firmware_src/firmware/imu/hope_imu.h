#ifndef HOPE_IMU_H
#define HOPE_IMU_H

#include <stdint.h>

#define HOPE_IMU_VERSION 1u
#define HOPE_IMU_DATA_OPCODE 0xd0u
#define HOPE_IMU_META_OPCODE 0xd1u
#define HOPE_IMU_SELECTOR 0x64u
#define HOPE_IMU_TICK_NS 25000u

enum hope_imu_flags {
    HOPE_IMU_TIME_RECONSTRUCTED = 1u << 0,
    HOPE_IMU_FIFO_OVERRUN = 1u << 1,
    HOPE_IMU_PAIRING_GAP = 1u << 2,
    HOPE_IMU_TX_DROP = 1u << 3,
    HOPE_IMU_CONFIG_CHANGED = 1u << 4,
    HOPE_IMU_CLOCK_DISCONTINUITY = 1u << 5,
    HOPE_IMU_SENSOR_ERROR = 1u << 6,
    HOPE_IMU_WARMUP = 1u << 7
};

struct hope_imu_record {
    uint32_t sequence;
    uint32_t timestamp_ticks;
    int16_t accel[3];
    int16_t gyro[3];
    uint16_t flags;
};

struct hope_imu_metadata {
    uint8_t who_am_i;
    uint8_t ctrl1_xl;
    uint8_t ctrl2_g;
    uint8_t fifo_ctrl3;
    uint8_t fifo_ctrl4;
    uint8_t ctrl10_c;
    uint32_t tick_ns;
    uint16_t odr_hz;
    uint8_t capabilities;
};

/* One FIFO time slot only: retaining four indexed slots could accidentally
 * join data across the sensor's two-bit TAG_CNT wrap after a missing sample. */
struct hope_imu_parser {
    uint32_t next_sequence;
    uint32_t last_ticks;
    uint32_t ticks;
    int16_t accel[3];
    int16_t gyro[3];
    uint16_t pending_flags;
    uint8_t seen;
    uint8_t slot;
    uint8_t have_slot;
    uint8_t have_time;
    uint8_t emitted;
    uint8_t seek_timestamp;
};

void hope_imu_parser_init(struct hope_imu_parser *parser);
void hope_imu_parser_loss(struct hope_imu_parser *parser, uint16_t flags);
/* tag is the original full FIFO tag byte, including TAG_CNT and parity.
 * Returns1 only for accel+gyro+hardware timestamp from the same FIFO slot.
 * Timestamp and channel order are deliberately unrestricted. */
int hope_imu_parser_feed(struct hope_imu_parser *parser, uint8_t tag,
                         const uint8_t payload[6], struct hope_imu_record *record);

/* Two complete UART16 frames; no existing C9 acceleration layout is changed. */
void hope_imu_encode_record(const struct hope_imu_record *record,
                            uint8_t part_a[16], uint8_t part_b[16]);
void hope_imu_encode_metadata(const struct hope_imu_metadata *metadata,
                              uint8_t frame[16]);

#endif

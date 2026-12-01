/* On-ring fall detector, portable state machine.
 *
 * Deliberately allocation-free and libc-free.  The caller owns one
 * struct fall_ctx (in RAM) and feeds samples at 25-100 Hz.  Time is in
 * milliseconds from any monotonic source.
 *
 * Thresholds follow docs/FALL_DETECTOR.md: free fall, impact, post-impact
 * stillness with an orientation change, then a long debounce.  The detector
 * is conservative on purpose; a false alarm costs battery and trust.
 */
#ifndef FALL_H
#define FALL_H

#include <stdint.h>

enum {
    FALL_EVENT_NONE = 0,
    FALL_EVENT_DETECTED = 1u << 0,
    FALL_EVENT_CANCELLED = 1u << 1,
};

struct fall_ctx {
    uint32_t t_start;       /* start of current free-fall window */
    uint32_t t_impact;
    uint32_t t_last_sample;
    uint32_t t_last_alert;
    int32_t  ref_x, ref_y, ref_z; /* pre-fall gravity vector, counts */
    int32_t  still_ref_x, still_ref_y, still_ref_z;
    uint16_t ff_ms;         /* accumulated free-fall time */
    uint16_t still_ms;      /* accumulated post-impact stillness */
    uint8_t  state;
    uint8_t  debounce;
    uint8_t  reserved[2];
};

void fall_init(struct fall_ctx *c, uint32_t now_ms);
uint32_t fall_feed(struct fall_ctx *c, int16_t x, int16_t y, int16_t z,
                   uint32_t now_ms);

#endif

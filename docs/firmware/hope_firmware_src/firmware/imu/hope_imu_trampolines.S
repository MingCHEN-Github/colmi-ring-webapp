.syntax unified
.thumb
.text
.balign 2

.global hope_control_case
.type hope_control_case,%function
.thumb_func
hope_control_case:
    push.w {r0-r3, r12, lr}
    bl hope_control
    pop.w {r0-r3, r12, lr}
    b.w hope_vendor_control_epilogue
.size hope_control_case, .-hope_control_case

.global hope_original_fifo
.type hope_original_fifo,%function
.thumb_func
hope_original_fifo:
    push.w {r4-r8, lr}
    b.w hope_vendor_fifo_continue
.size hope_original_fifo, .-hope_original_fifo

.global hope_original_gesture_start
.type hope_original_gesture_start,%function
.thumb_func
hope_original_gesture_start:
    push {r3-r5, lr}
    movw r4, #0x304e
    movt r4, #0x2001
    b.w hope_vendor_gesture_start_continue
.size hope_original_gesture_start, .-hope_original_gesture_start

.global hope_original_gesture_resume
.type hope_original_gesture_resume,%function
.thumb_func
hope_original_gesture_resume:
    push {r3-r5, lr}
    movs r3, #0
    b.w hope_vendor_gesture_resume_continue
.size hope_original_gesture_resume, .-hope_original_gesture_resume

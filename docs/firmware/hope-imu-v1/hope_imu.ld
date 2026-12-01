ENTRY(hope_main)
MEMORY { PATCH (rx) : ORIGIN = 0x7d80c, LENGTH = 4096 }
hope_vendor_control_epilogue = 0x28521;
hope_vendor_fifo_continue = 0x2d755;
hope_vendor_gesture_start_continue = 0x2dd6d;
hope_vendor_gesture_resume_continue = 0x2ddc5;
SECTIONS {
 .text : { *(.text .text.*) *(.rodata .rodata.*) } > PATCH
 .data : { *(.data .data.*) } > PATCH
 .bss : { *(.bss .bss.* COMMON) } > PATCH
 /DISCARD/ : { *(.ARM.exidx*) *(.ARM.extab*) *(.comment*) }
}
ASSERT(SIZEOF(.data) == 0, "mutable globals not allowed")
ASSERT(SIZEOF(.bss) == 0, "mutable globals not allowed")

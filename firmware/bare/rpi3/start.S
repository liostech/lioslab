// Entered at EL2 with the MMU off; drops to EL1 and calls main.
.section .text.boot, "ax"
.globl _start
_start:
    mrs x0, mpidr_el1
    and x0, x0, #3
    cbnz x0, park
    ldr x1, =_start
    msr sp_el1, x1
    mrs x0, CurrentEL
    cmp x0, #8
    b.ne 1f
    mov x0, #(1 << 31)
    msr hcr_el2, x0
    mov x0, #3
    msr cnthctl_el2, x0
    msr cntvoff_el2, xzr
    mov x0, #0x3c5
    msr spsr_el2, x0
    adr x0, 1f
    msr elr_el2, x0
    eret
1:  ldr x1, =_start
    mov sp, x1
    mov x0, #(3 << 20)
    msr cpacr_el1, x0
    isb
    ldr x0, =vectors
    msr vbar_el1, x0
    ldr x1, =__bss_start
    ldr x2, =__bss_end
2:  cmp x1, x2
    b.hs 3f
    str xzr, [x1], #8
    b 2b
3:  bl main
park:
    wfe
    b park

// Secondary cores: same drop to EL1, a stack each, then secondary(core).
.globl secondary_start
secondary_start:
    mrs x0, CurrentEL
    cmp x0, #8
    b.ne 1f
    mov x0, #(1 << 31)
    msr hcr_el2, x0
    mov x0, #0x3c5
    msr spsr_el2, x0
    adr x0, 1f
    msr elr_el2, x0
    eret
1:  mov x0, #(3 << 20)
    msr cpacr_el1, x0
    isb
    mrs x0, mpidr_el1
    and x0, x0, #3
    ldr x1, =_start
    sub x1, x1, x0, lsl #14
    mov sp, x1
    bl secondary
    b park

.macro save
    sub sp, sp, #272
    stp x0, x1, [sp, #0]
    stp x2, x3, [sp, #16]
    stp x4, x5, [sp, #32]
    stp x6, x7, [sp, #48]
    stp x8, x9, [sp, #64]
    stp x10, x11, [sp, #80]
    stp x12, x13, [sp, #96]
    stp x14, x15, [sp, #112]
    stp x16, x17, [sp, #128]
    stp x18, x29, [sp, #144]
    str x30, [sp, #160]
.endm
.macro restore
    ldp x0, x1, [sp, #0]
    ldp x2, x3, [sp, #16]
    ldp x4, x5, [sp, #32]
    ldp x6, x7, [sp, #48]
    ldp x8, x9, [sp, #64]
    ldp x10, x11, [sp, #80]
    ldp x12, x13, [sp, #96]
    ldp x14, x15, [sp, #112]
    ldp x16, x17, [sp, #128]
    ldp x18, x29, [sp, #144]
    ldr x30, [sp, #160]
    add sp, sp, #272
.endm
.macro entry handler
    .align 7
    b 9f
    .pushsection .text
9:  save
    mrs x0, esr_el1
    mrs x1, elr_el1
    mrs x2, far_el1
    bl \handler
    restore
    eret
    .popsection
.endm
.align 11
vectors:
    entry on_exception
    entry on_irq
    entry on_irq
    entry on_exception
    entry on_exception
    entry on_irq
    entry on_irq
    entry on_exception
    entry on_exception
    entry on_irq
    entry on_irq
    entry on_exception
    entry on_exception
    entry on_irq
    entry on_irq
    entry on_exception

SECTIONS {
  . = ORIGIN_CODE;
  .text : { KEEP(*(.init)) *(.text .text.* .literal .literal.*) *(.cases) *(.rodata .rodata.*) }
  . = ORIGIN_DATA;
  .bss (NOLOAD) : { *(.data .data.* .sdata .sdata.*) *(.bss .bss.* .sbss .sbss.* COMMON) }
  __stack = STACK;
  /DISCARD/ : { *(.comment) *(.note*) *(.xt.*) *(.xtensa.info) *(.riscv.attributes) *(.ARM.*) *(.eh_frame) }
}

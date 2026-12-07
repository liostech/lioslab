"""Random instruction sequences for one CPU, as assembly: gen.py <cpu>

Every case is `STRIDE` bytes of code that ends by going back to the harness in
isa.c. Cases are grouped in classes; `class_start` and `class_mem` describe them.
"""

import random
import sys

R = random.Random(1)
ri = R.randint
pick = R.choice


def rv32():
    regs = [f"x{i}" for i in range(1, 31)]
    rd = lambda: pick(regs)
    rs = lambda: pick(regs + ["x0"])
    low = lambda: f"x{ri(8, 15)}"
    c = ".option push\n.option {}\n{}\n.option pop"
    full = lambda s: c.format("norvc", s)
    ops = "add sub sll slt sltu xor srl sra or and".split()
    md = "mul mulh mulhsu mulhu div divu rem remu".split()
    imm = "addi slti sltiu xori ori andi".split()

    def mem(width):
        b, off = rd(), ri(0, 60)
        k = pick(["lw lh lhu lb lbu", "sw sh sb"][width].split())
        reg = rd()
        while reg == b:
            reg = rd()
        return full(f"addi {b}, x31, 128+{off}\n{k} {reg}, {ri(-16, 40)}({b})")

    def cmem():
        b, d = low(), low()
        return pick([
            f"addi {b}, x31, 160\nc.lw {d}, {ri(0, 15) * 4}({b})",
            f"addi {b}, x31, 160\nc.sw {d}, {ri(0, 15) * 4}({b})",
            f"addi x2, x31, 160\nc.lwsp {rd()}, {ri(0, 15) * 4}(x2)",
            f"addi x2, x31, 160\nc.swsp {rd()}, {ri(0, 15) * 4}(x2)",
        ])

    def calu():
        r = rd()
        while r == "x2":
            r = rd()
        return pick([
            lambda: f"c.add {rd()}, {rd()}", lambda: f"c.mv {rd()}, {rd()}",
            lambda: f"c.{pick(['sub', 'xor', 'or', 'and'])} {low()}, {low()}",
            lambda: f"c.addi {rd()}, {pick([-32, -1, 1, 5, 31])}", lambda: f"c.li {rd()}, {ri(-32, 31)}",
            lambda: f"c.lui {r}, {pick([1, 7, 31, 0xFFFE0, 0xFFFFF])}", lambda: f"c.slli {rd()}, {ri(1, 31)}",
            lambda: f"c.srli {low()}, {ri(1, 31)}", lambda: f"c.srai {low()}, {ri(1, 31)}",
            lambda: f"c.andi {low()}, {ri(-32, 31)}", lambda: f"c.addi4spn {low()}, sp, {ri(1, 255) * 4}",
            lambda: f"c.addi16sp sp, {pick([-512, -16, 16, 496])}",
        ])()

    def cjump():
        return pick([
            f"c.beqz {low()}, 1f\nc.addi {rd()}, 1\n1: c.addi {rd()}, 2",
            f"c.bnez {low()}, 1f\nc.addi {rd()}, 1\n1: c.addi {rd()}, 2",
            f"c.j 1f\nc.addi {rd()}, 1\n1: c.addi {rd()}, 2",
            f"c.jal 1f\nc.addi {rd()}, 1\n1: c.addi {rd()}, 2",
            f"auipc x5, 0\naddi x5, x5, 12\nc.jr x5\nc.addi x6, 1\n.balign 4\nc.addi x7, 1",
            f"auipc x5, 0\naddi x5, x5, 12\nc.jalr x5\nc.addi x6, 1\n.balign 4\nc.addi x7, 1",
        ])

    def csr():
        v, z = rd(), ri(0, 31)
        k = pick(["csrrw", "csrrs", "csrrc"])
        return full(f"csrw mscratch, {v}\n{k} {rd()}, mscratch, {rs()}\n{k}i {rd()}, mscratch, {z}")

    return [
        (2000, 0, lambda: full(f"{pick(ops)} {rd()}, {rs()}, {rs()}")),
        (2000, 0, lambda: full(f"{pick(md)} {rd()}, {rs()}, {rs()}")),
        (1500, 0, lambda: full(f"{pick(imm)} {rd()}, {rs()}, {ri(-2048, 2047)}")),
        (500, 0, lambda: full(f"{pick(['slli', 'srli', 'srai'])} {rd()}, {rs()}, {ri(0, 31)}")),
        (300, 0, lambda: full(f"{pick(['lui', 'auipc'])} {rd()}, {ri(0, 0xFFFFF)}")),
        (800, 1, lambda: mem(0)),
        (800, 1, lambda: mem(1)),
        (1500, 0, lambda: full(f"{pick('beq bne blt bge bltu bgeu'.split())} {rs()}, {rs()}, 1f\naddi {rd()}, x0, 1\n1: addi {rd()}, x0, 2")),
        (300, 0, lambda: full(f"jal {rs()}, 1f\naddi {rd()}, x0, 1\n1: addi {rd()}, x0, 2")),
        (300, 0, lambda: full(f"auipc x9, 0\njalr {rs()}, {pick([12, 13])}(x9)\naddi {rd()}, x0, 1\naddi {rd()}, x0, 2")),
        (2000, 0, calu),
        (600, 1, cmem),
        (400, 0, cjump),
        (400, 0, csr),
    ], "j back", 32, ".option norelax\n"


def xtensa():
    rd = lambda: f"a{ri(2, 15)}"
    b4 = [-1, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256]
    b4u = [32768, 65536] + b4[2:]
    three = "add sub and or xor addx2 addx4 addx8 subx2 subx4 subx8 min max minu maxu mul16u mul16s mull".split()

    def shift():
        a, b, d = rd(), rd(), rd()
        return pick([
            f"ssr {b}\nsrl {d}, {a}", f"ssl {b}\nsll {d}, {a}", f"ssr {b}\nsra {d}, {a}",
            f"ssai {ri(0, 31)}\nsrc {d}, {a}, {b}", f"ssa8l {b}\nsrc {d}, {a}, {rd()}", f"ssl {b}\nsrc {d}, {a}, {rd()}",
            f"slli {d}, {a}, {ri(1, 31)}", f"srli {d}, {a}, {ri(0, 15)}", f"srai {d}, {a}, {ri(0, 31)}",
        ])

    def extui():
        s = ri(0, 31)
        return f"extui {rd()}, {rd()}, {s}, {ri(1, min(16, 32 - s))}"

    def load():
        b = rd()
        k, scale = pick([("l8ui", 1), ("l16ui", 2), ("l16si", 2), ("l32i", 4), ("l32i.n", 4)])
        return f"addi {b}, a1, {128 - 16 + ri(0, 3) * 4}\n{k} {rd()}, {b}, {ri(4, 12) * 4 + ri(0, 3) // scale * scale}"

    def store():
        b = rd()
        k, scale = pick([("s8i", 1), ("s16i", 2), ("s32i", 4), ("s32i.n", 4)])
        return f"addi {b}, a1, {128 - 16 + ri(0, 3) * 4}\n{k} {rd()}, {b}, {ri(4, 12) * 4 + ri(0, 3) // scale * scale}"

    def branch():
        a, b = rd(), rd()
        op = pick([
            lambda: f"{pick('beq bne blt bge bltu bgeu bany bnone ball bnall bbc bbs'.split())} {a}, {b}",
            lambda: f"{pick('beqi bnei blti bgei'.split())} {a}, {pick(b4)}", lambda: f"{pick('bltui bgeui'.split())} {a}, {pick(b4u)}",
            lambda: f"{pick('beqz bnez bltz bgez beqz.n bnez.n'.split())} {a}", lambda: f"{pick('bbci bbsi'.split())} {a}, {ri(0, 31)}",
        ])()
        return f"{op}, 1f\nmovi.n {rd()}, 1\n1: movi.n {rd()}, 2"

    def loop():
        n, x = pick([(a, b) for a in range(2, 16) for b in range(2, 16) if a != b])
        # LOOPNEZ takes a negative count as a very large one.
        k = pick(["loop", "loopnez", "loopgtz"])
        count = ri(1, 6) if k == "loop" else ri(0, 6) if k == "loopnez" else ri(-6, 6)
        return f"movi.n a{n}, {count}\n{k} a{n}, 1f\naddi.n a{x}, a{x}, 3\nadd.n {rd()}, a{x}, {rd()}\n1:"

    def mac():
        a, b = rd(), rd()
        h = pick(["ll", "lh", "hl", "hh"])
        return pick([f"mul.aa.{h} {a}, {b}", f"umul.aa.{h} {a}, {b}", f"mula.aa.{h} {a}, {b}", f"muls.aa.{h} {a}, {b}",
                     f"wsr.m0 {a}\nmula.da.{h} m0, {b}", f"wsr.m2 {a}\nwsr.m1 {b}\nmuls.dd.{h} m1, m2"])

    def fp():
        x, y, z = rd(), rd(), rd()
        head = f"wfr f1, {x}\nwfr f2, {y}\nwfr f3, {z}\n"
        return head + pick([
            lambda: f"{pick(['add.s', 'sub.s', 'mul.s'])} f3, f1, f2\n{result(x)}",
            lambda: f"{pick(['madd.s', 'msub.s'])} f3, f1, f2\n{result(x)}",
            lambda: f"{pick(['abs.s', 'neg.s', 'mov.s'])} f3, f1\nrfr {rd()}, f3",
            lambda: f"{pick(['trunc.s', 'round.s', 'floor.s', 'ceil.s', 'utrunc.s'])} {rd()}, f1, {ri(0, 15)}",
            lambda: f"{pick(['float.s', 'ufloat.s'])} f3, {rd()}, {ri(0, 15)}\nrfr {rd()}, f3",
            lambda: f"{pick(['oeq.s', 'ueq.s', 'olt.s', 'ult.s', 'ole.s', 'ule.s', 'un.s'])} b0, f1, f2\nmovi.n {x}, 1\nbt b0, 1f\nmovi.n {x}, 2\n1:",
            lambda: f"{pick(['moveqz.s', 'movnez.s', 'movltz.s', 'movgez.s'])} f3, f1, {rd()}\nrfr {rd()}, f3",
        ])()

    # Which NaN comes out differs between this core's unit and the ESP32's.
    def result(d):
        return f"rfr {d}, f3\nun.s b0, f3, f3\nbf b0, 1f\nmovi.n {d}, 1\n1:"

    # No QEMU core has all of the ESP32's options: high multiply and divide are
    # left to the unit tests.
    return [
        (3000, 0, lambda: f"{pick(three)} {rd()}, {rd()}, {rd()}"),
        (400, 0, lambda: f"{pick('abs neg nsa nsau mov.n'.split())} {rd()}, {rd()}"),
        (1500, 0, shift),
        (500, 0, extui),
        (500, 0, lambda: f"{pick(['sext', 'clamps'])} {rd()}, {rd()}, {ri(7, 22)}"),
        (800, 0, lambda: pick([
            f"addi {rd()}, {rd()}, {ri(-128, 127)}", f"addmi {rd()}, {rd()}, {ri(-128, 127) * 256}", f"movi {rd()}, {ri(-2048, 2047)}",
            f"movi.n {rd()}, {ri(-32, 95)}", f"add.n {rd()}, {rd()}, {rd()}", f"addi.n {rd()}, {rd()}, {pick([-1] + list(range(1, 16)))}"])),
        (500, 0, lambda: f"{pick('moveqz movnez movltz movgez'.split())} {rd()}, {rd()}, {rd()}"),
        (800, 1, load),
        (800, 1, store),
        (2000, 0, branch),
        (500, 0, loop),
        (1000, 0, mac),
        (2500, 0, fp),
    ], "ret", 32, ""


def armv6m():
    lo = lambda: f"r{ri(0, 7)}"
    hi = lambda: f"r{ri(0, 12)}"
    alu = "ands eors lsls lsrs asrs adcs sbcs rors tst cmp cmn orrs bics mvns".split()

    def mul():
        d = lo()
        return f"muls {d}, {lo()}, {d}"

    def mem():
        k, s = pick([("ldr", 4), ("ldrh", 2), ("ldrb", 1), ("str", 4), ("strh", 2), ("strb", 1)])
        t = f"r{ri(0, 5)}"
        if R.random() < .5:
            return f"{k} {t}, [r7, #{ri(0, 31) * s}]"
        k = pick([k] + [x for x in ("ldrsh", "ldrsb") if k.startswith("ldr")])
        s = 2 if k.endswith("h") else 1 if k.endswith("b") else 4
        return f"movs r6, #{ri(0, 120 // s) * s}\n{k} {t}, [r7, r6]"

    def block():
        regs = ", ".join(f"r{i}" for i in sorted(R.sample(range(0, 7), ri(1, 6))))
        return pick([f"stmia r7!, {{{regs}}}", f"ldmia r7!, {{{regs}}}", f"push {{{regs}}}\npop {{{regs}}}",
                     f"push {{{regs}}}\nldr {lo()}, [sp, #0]\nadd sp, #{4 * (regs.count(',') + 1)}",
                     f"sub sp, #16\nstr {lo()}, [sp, #4]\nldr {lo()}, [sp, #4]\nadd sp, #16"])

    conds = "eq ne cs cc mi pl vs vc hi ls ge lt gt le".split()
    return [
        (2500, 0, lambda: pick([
            f"{pick(['lsls', 'lsrs', 'asrs'])} {lo()}, {lo()}, #{ri(1, 31)}", f"lsrs {lo()}, {lo()}, #32", f"asrs {lo()}, {lo()}, #32",
            f"movs {lo()}, {lo()}", f"{pick(['adds', 'subs'])} {lo()}, {lo()}, {lo()}",
            f"{pick(['adds', 'subs'])} {lo()}, {lo()}, #{ri(0, 7)}", f"{pick(['movs', 'cmp', 'adds', 'subs'])} {lo()}, #{ri(0, 255)}"])),
        (3000, 0, lambda: f"{pick(alu)} {lo()}, {lo()}"),
        (600, 0, lambda: pick([mul(), f"rsbs {lo()}, {lo()}, #0"])),
        (600, 0, lambda: pick([f"add {hi()}, {hi()}", f"mov {hi()}, {hi()}", f"cmp {hi()}, {hi()}"])),
        (600, 0, lambda: f"{pick('sxth sxtb uxth uxtb rev rev16 revsh'.split())} {lo()}, {lo()}"),
        (1500, 1, mem),
        (600, 1, block),
        (1200, 0, lambda: f"cmp {lo()}, {lo()}\nb{pick(conds)} 1f\nmovs {lo()}, #1\n1: movs {lo()}, #2"),
        (600, 0, lambda: f"b{pick(conds)} 1f\nmovs {lo()}, #1\n1: movs {lo()}, #2"),
        (300, 0, lambda: pick([f"add {lo()}, sp, #{ri(0, 255) * 4}", f"nop\nadr {lo()}, 1f\nmovs {lo()}, #1\n.balign 4\n1: nop",
                               f"mrs {hi()}, apsr", f"msr apsr_nzcvq, {hi()}", f"mov r12, lr\nbl 1f\nmovs r0, #1\n1: mov r1, lr\nmov lr, r12",
                               "adr r3, 1f\nadds r3, #1\nbx r3\n.balign 4\n1: movs r4, #7"])),
    ], "bx lr", 16, ".syntax unified\n.thumb\n"


def avr():
    rr = lambda: f"r{ri(0, 31)}"
    hi = lambda: f"r{ri(16, 31)}"
    two = "add adc sub sbc and or eor mov cp cpc".split()

    def ptr():
        n, x = pick([("26", "X"), ("28", "Y"), ("30", "Z")])
        t = pick([i for i in range(0, 32) if i not in (int(n), int(n) + 1)])
        # X has no displacement.
        a = pick([x, f"{x}+", f"-{x}"] + ([] if x == "X" else [f"{x}+{ri(0, 30)}"]))
        ld = pick(["ld", "st"])
        if x != "X" and "+" in a and not a.endswith("+"):
            ld += "d"
        op = f"{ld} r{t}, {a}" if ld[0] == "l" else f"{ld} {a}, r{t}"
        return f"ldi r{n}, lo8(mem+16)\nldi r{int(n) + 1}, hi8(mem+16)\n{op}"

    def lpm():
        a = ri(0, 200)
        k = pick(["lpm", f"lpm r{ri(0, 29)}, Z", f"lpm r{ri(0, 29)}, Z+", "elpm", f"elpm r{ri(0, 29)}, Z"])
        return f"ldi r30, lo8(table+{a})\nldi r31, hi8(table+{a})\n{k}"

    flags = "hcnvzts"
    return [
        (1200, 0, lambda: f"{pick(two)} {rr()}, {rr()}"),
        (600, 0, lambda: f"{pick('subi sbci andi ori cpi ldi'.split())} {hi()}, {ri(0, 255)}"),
        (500, 0, lambda: f"{pick('com neg swap inc dec asr lsr ror'.split())} {rr()}"),
        (300, 0, lambda: f"{pick(['adiw', 'sbiw'])} r{pick([24, 26, 28, 30])}, {ri(0, 63)}"),
        (500, 0, lambda: pick([f"mul {rr()}, {rr()}", f"muls {hi()}, {hi()}", f"{pick(['mulsu', 'fmul', 'fmuls', 'fmulsu'])} r{ri(16, 23)}, r{ri(16, 23)}"])),
        (200, 0, lambda: pick([f"movw r{ri(0, 15) * 2}, r{ri(0, 15) * 2}", f"bst {rr()}, {ri(0, 7)}\nbld {rr()}, {ri(0, 7)}", f"bset {ri(0, 6)}", f"bclr {ri(0, 6)}"])),
        (500, 0, lambda: pick([f"{pick(['sbrc', 'sbrs'])} {rr()}, {ri(0, 7)}", f"cpse {rr()}, {rr()}"]) + "\n" + pick([f"inc {rr()}", f"lds {rr()}, mem"]) + f"\ndec {rr()}"),
        (300, 0, lambda: f"br{pick(['bs', 'bc'])} {ri(0, 6)}, 1f\ninc {rr()}\n1: dec {rr()}"),
        (600, 1, ptr),
        (200, 1, lambda: pick([f"lds {rr()}, mem+{ri(0, 63)}", f"sts mem+{ri(0, 63)}, {rr()}", f"push {rr()}\npop {rr()}"])),
        (200, 0, lpm),
        (200, 0, lambda: pick([f"rjmp 1f\ninc {rr()}\n1: dec {rr()}", f"rcall 1f\nrjmp 2f\n1: inc {rr()}\nret\n2:", f"in {rr()}, 0x3f"])),
    ], "jmp back", 16, ""


cpu = sys.argv[1]
classes, end, stride, head = {"rv32": rv32, "xtensa": xtensa, "armv6m": armv6m, "avr": avr}[cpu]()
out = ['.section .cases,"ax"', head, f".balign {stride}", ".global cases", "cases:"]
data = []
for n, mem, make in classes:
    data.append((n, mem))
    for _ in range(n):
        # Each on its own line: local labels repeat.
        out += [make(), end, f".balign {stride}"]
if cpu == "avr":
    out = ['.section .progmem.data.isa,"a"', ".global table", "table:", ".byte " + ", ".join(str(ri(0, 255)) for _ in range(260))] + out
print("\n".join(out))
with open(sys.argv[2], "w") as f:
    f.write(f"#define STRIDE {stride}\n#define CLASSES {len(data)}\n#define COUNTS {', '.join(str(n) for n, _ in data)}\n#define USES_MEM {', '.join(str(m) for _, m in data)}\n")

//! Programmable I/O: two blocks of four state machines, executed instruction
//! by instruction on their own divided clock.

use lio_core::Pads;

const FP: u64 = 256; // state machine time is in 1/256 cycles

#[derive(Clone, Copy)]
struct Fifo8 {
    buf: [u32; 8],
    head: u8,
    len: u8,
}

impl Fifo8 {
    const fn new() -> Self {
        Fifo8 { buf: [0; 8], head: 0, len: 0 }
    }
    fn push(&mut self, v: u32) {
        self.buf[((self.head + self.len) & 7) as usize] = v;
        self.len += 1;
    }
    fn pop(&mut self) -> u32 {
        let v = self.buf[self.head as usize];
        self.head = (self.head + 1) & 7;
        self.len -= 1;
        v
    }
}

#[derive(Clone, Copy)]
struct Sm {
    enabled: bool,
    clkdiv: u32,
    exec: u32,
    shift: u32,
    pinctrl: u32,
    pc: u8,
    x: u32,
    y: u32,
    isr: u32,
    osr: u32,
    isr_n: u32,
    osr_n: u32,
    delay: u32,
    forced: Option<u16>,
    /// Stalled instruction to retry instead of fetching (EXEC'd or forced).
    stalled_exec: Option<u16>,
    irq_wait: bool,
    stalled: bool,
    next: u64,
    tx: Fifo8,
    rx: Fifo8,
    last_op: u16,
}

impl Sm {
    const fn new() -> Self {
        Sm {
            enabled: false,
            clkdiv: 0x0001_0000,
            exec: 0x0001_F000,
            shift: 0x000C_0000,
            pinctrl: 0x1400_0000,
            pc: 0,
            x: 0,
            y: 0,
            isr: 0,
            osr: 0,
            isr_n: 0,
            osr_n: 32,
            delay: 0,
            forced: None,
            stalled_exec: None,
            irq_wait: false,
            stalled: false,
            next: 0,
            tx: Fifo8::new(),
            rx: Fifo8::new(),
            last_op: 0,
        }
    }
    fn period(&self) -> u64 {
        let int = (self.clkdiv >> 16) as u64;
        let frac = ((self.clkdiv >> 8) & 0xFF) as u64;
        if int == 0 { 65536 * FP } else { int * FP + frac }
    }
    fn tx_cap(&self) -> u8 {
        if self.shift & (1 << 30) != 0 {
            8
        } else if self.shift & (1 << 31) != 0 {
            0
        } else {
            4
        }
    }
    fn rx_cap(&self) -> u8 {
        if self.shift & (1 << 31) != 0 {
            8
        } else if self.shift & (1 << 30) != 0 {
            0
        } else {
            4
        }
    }
    fn push_thresh(&self) -> u32 {
        thresh(self.shift >> 20)
    }
    fn pull_thresh(&self) -> u32 {
        thresh(self.shift >> 25)
    }
}

fn thresh(v: u32) -> u32 {
    if v & 31 == 0 { 32 } else { v & 31 }
}

fn mask_at(base: u32, count: u32) -> u32 {
    let m = if count >= 32 { u32::MAX } else { (1 << count) - 1 };
    m.rotate_left(base)
}

pub struct Pio {
    sm: [Sm; 4],
    mem: [u16; 32],
    irq: u8,
    fdebug: u32,
    inte: [u32; 2],
    intf: [u32; 2],
    pub out: u32,
    pub oe: u32,
    /// Pins whose out/oe changed since the bus last looked.
    pub touched: u32,
    /// A FIFO level changed; DMA may have work.
    pub poked: bool,
}

enum Flow {
    Next,
    Jump(u8),
    Stall,
}

impl Pio {
    pub const fn new() -> Self {
        Pio {
            sm: [Sm::new(); 4],
            mem: [0; 32],
            irq: 0,
            fdebug: 0,
            inte: [0; 2],
            intf: [0; 2],
            out: 0,
            oe: 0,
            touched: 0,
            poked: false,
        }
    }

    fn set_out(&mut self, mask: u32, val: u32) {
        let new = (self.out & !mask) | (val & mask);
        self.touched |= new ^ self.out;
        self.out = new;
    }
    fn set_oe(&mut self, mask: u32, val: u32) {
        let new = (self.oe & !mask) | (val & mask);
        self.touched |= new ^ self.oe;
        self.oe = new;
    }

    pub fn active(&self) -> bool {
        self.sm.iter().any(|s| s.enabled)
    }

    /// Earliest cycle at which a state machine can make progress by itself.
    /// A stalled machine only resumes after something outside it changes, but
    /// an input wait depends on pins, so it keeps polling.
    pub fn next_cycle(&self) -> u64 {
        let mut n = u64::MAX;
        for s in &self.sm {
            if s.enabled && !self.parked(s) {
                n = n.min(s.next.div_ceil(FP));
            }
        }
        n
    }

    /// Blocked on a FIFO or IRQ flag, i.e. nothing pin-related can unblock it.
    fn parked(&self, s: &Sm) -> bool {
        s.stalled && s.last_op >> 13 != 1
    }

    /// Run every state machine up to cycle `now`.
    pub fn tick(&mut self, now: u64, pads: &mut Pads, resolve: &mut dyn FnMut(&mut Pads, u32, u32, u32)) {
        let now = now * FP;
        loop {
            let mut best = usize::MAX;
            let mut at = now + 1;
            for (i, s) in self.sm.iter().enumerate() {
                if s.enabled && s.next < at {
                    at = s.next;
                    best = i;
                }
            }
            if best == usize::MAX {
                break;
            }
            if self.sm.iter().filter(|s| s.enabled).all(|s| self.parked(s) && !self.can_resume(s)) {
                // Nothing can happen: skip everyone to the present.
                for s in &mut self.sm {
                    if s.enabled && s.next <= now {
                        let p = s.period();
                        s.next += ((now - s.next) / p + 1) * p;
                    }
                }
                break;
            }
            let period = self.sm[best].period();
            self.sm[best].next += period;
            self.clock(best, pads);
            if self.touched != 0 {
                let saved = pads.now;
                pads.now = at / FP;
                let t = core::mem::take(&mut self.touched);
                resolve(pads, t, self.out, self.oe);
                pads.now = saved;
            }
        }
    }

    fn can_resume(&self, s: &Sm) -> bool {
        match s.last_op >> 13 {
            4 if s.last_op & 0x80 != 0 => s.tx.len > 0,
            4 => s.rx.len < s.rx_cap(),
            3 => s.tx.len > 0,
            2 => s.rx.len < s.rx_cap(),
            6 => true,
            _ => true,
        }
    }

    fn clock(&mut self, i: usize, pads: &mut Pads) {
        if self.sm[i].delay > 0 {
            self.sm[i].delay -= 1;
            return;
        }
        let s = &mut self.sm[i];
        let (op, is_exec) = if let Some(op) = s.forced.take().or(s.stalled_exec.take()) {
            (op, true)
        } else {
            (self.mem[s.pc as usize & 31], false)
        };
        self.exec(i, op, is_exec, pads);
    }

    /// `is_exec`: the instruction did not come from program memory, so it does
    /// not advance PC.
    fn exec(&mut self, i: usize, op: u16, is_exec: bool, pads: &mut Pads) {
        let s = self.sm[i];
        let side_count = s.pinctrl >> 29;
        let delay_side = (op as u32 >> 8) & 31;
        let side_en = s.exec & (1 << 30) != 0;
        let delay_bits = 5 - side_count;
        let delay = delay_side & ((1 << delay_bits) - 1);
        if side_count > 0 {
            let mut side = delay_side >> delay_bits;
            let mut n = side_count;
            let mut on = true;
            if side_en {
                n -= 1;
                on = side & (1 << n) != 0;
                side &= (1 << n) - 1;
            }
            if on && n > 0 {
                let base = (s.pinctrl >> 10) & 31;
                let m = mask_at(base, n);
                if s.exec & (1 << 29) != 0 {
                    self.set_oe(m, side.rotate_left(base));
                } else {
                    self.set_out(m, side.rotate_left(base));
                }
            }
        }
        self.sm[i].last_op = op;
        let mut exec_next = None;
        let flow = self.run_op(i, op, pads, &mut exec_next);
        let s = &mut self.sm[i];
        match flow {
            Flow::Stall => {
                s.stalled = true;
                if is_exec {
                    s.stalled_exec = Some(op);
                }
                return;
            }
            Flow::Jump(t) => s.pc = t & 31,
            Flow::Next => {
                if !is_exec {
                    let top = ((s.exec >> 12) & 31) as u8;
                    s.pc = if s.pc == top { ((s.exec >> 7) & 31) as u8 } else { (s.pc + 1) & 31 };
                }
            }
        }
        s.stalled = false;
        // Delay on the instruction that triggered an EXEC is ignored.
        if exec_next.is_some() {
            s.forced = exec_next;
        } else {
            s.delay = delay;
        }
    }

    fn irq_index(i: usize, idx: u32) -> u32 {
        if idx & 0x10 != 0 { (idx & 4) | ((idx + i as u32) & 3) } else { idx & 7 }
    }

    fn run_op(&mut self, i: usize, op: u16, pads: &mut Pads, exec_next: &mut Option<u16>) -> Flow {
        let op = op as u32;
        match op >> 13 {
            // JMP
            0 => {
                let s = &mut self.sm[i];
                let take = match (op >> 5) & 7 {
                    0 => true,
                    1 => s.x == 0,
                    2 => {
                        let t = s.x != 0;
                        s.x = s.x.wrapping_sub(1);
                        t
                    }
                    3 => s.y == 0,
                    4 => {
                        let t = s.y != 0;
                        s.y = s.y.wrapping_sub(1);
                        t
                    }
                    5 => s.x != s.y,
                    6 => pads.is_high(((s.exec >> 24) & 31) as usize),
                    _ => s.osr_n < s.pull_thresh(),
                };
                if take { Flow::Jump((op & 31) as u8) } else { Flow::Next }
            }
            // WAIT
            1 => {
                let pol = op & 0x80 != 0;
                let idx = op & 31;
                let level = match (op >> 5) & 3 {
                    0 => pads.is_high(idx as usize),
                    1 => pads.is_high(((idx + (self.sm[i].pinctrl >> 15)) & 31) as usize),
                    2 => {
                        let n = Self::irq_index(i, idx);
                        let set = self.irq & (1 << n) != 0;
                        if set == pol && pol {
                            self.irq &= !(1 << n);
                        }
                        set
                    }
                    _ => false,
                };
                if level == pol { Flow::Next } else { Flow::Stall }
            }
            // IN
            2 => {
                let count = if op & 31 == 0 { 32 } else { op & 31 };
                let s = &mut self.sm[i];
                let autopush = s.shift & (1 << 16) != 0;
                if autopush && s.isr_n >= s.push_thresh() {
                    // Retry of a stalled autopush.
                    if s.rx.len >= s.rx_cap() {
                        return Flow::Stall;
                    }
                    let v = s.isr;
                    s.rx.push(v);
                    s.isr = 0;
                    s.isr_n = 0;
                    self.poked = true;
                    return Flow::Next;
                }
                let src = match (op >> 5) & 7 {
                    0 => pads.mask(0).rotate_right((s.pinctrl >> 15) & 31),
                    1 => s.x,
                    2 => s.y,
                    6 => s.isr,
                    7 => s.osr,
                    _ => 0,
                };
                let val = src & mask_at(0, count);
                s.isr = if count == 32 {
                    val
                } else if s.shift & (1 << 18) != 0 {
                    (s.isr >> count) | val << (32 - count)
                } else {
                    s.isr << count | val
                };
                s.isr_n = (s.isr_n + count).min(32);
                if autopush && s.isr_n >= s.push_thresh() {
                    if s.rx.len >= s.rx_cap() {
                        self.fdebug |= 1 << i;
                        return Flow::Stall;
                    }
                    let v = s.isr;
                    s.rx.push(v);
                    s.isr = 0;
                    s.isr_n = 0;
                    self.poked = true;
                }
                Flow::Next
            }
            // OUT
            3 => {
                let count = if op & 31 == 0 { 32 } else { op & 31 };
                let s = &mut self.sm[i];
                let autopull = s.shift & (1 << 17) != 0;
                if autopull && s.osr_n >= s.pull_thresh() {
                    if s.tx.len == 0 {
                        self.fdebug |= 1 << (24 + i);
                        return Flow::Stall;
                    }
                    s.osr = s.tx.pop();
                    s.osr_n = 0;
                    self.poked = true;
                }
                let val;
                if count == 32 {
                    val = s.osr;
                    s.osr = 0;
                } else if s.shift & (1 << 19) != 0 {
                    val = s.osr & mask_at(0, count);
                    s.osr >>= count;
                } else {
                    val = s.osr >> (32 - count);
                    s.osr <<= count;
                }
                s.osr_n = (s.osr_n + count).min(32);
                if autopull && s.osr_n >= s.pull_thresh() && s.tx.len > 0 {
                    s.osr = s.tx.pop();
                    s.osr_n = 0;
                    self.poked = true;
                }
                let s = self.sm[i];
                let m = mask_at(s.pinctrl & 31, (s.pinctrl >> 20) & 63);
                let rot = val.rotate_left(s.pinctrl & 31);
                match (op >> 5) & 7 {
                    0 => {
                        if s.exec & (1 << 18) == 0 || val & (1 << ((s.exec >> 19) & 31)) != 0 {
                            self.set_out(m, rot);
                        }
                    }
                    1 => self.sm[i].x = val,
                    2 => self.sm[i].y = val,
                    4 => self.set_oe(m, rot),
                    5 => return Flow::Jump(val as u8),
                    6 => {
                        self.sm[i].isr = val;
                        self.sm[i].isr_n = count;
                    }
                    7 => *exec_next = Some(val as u16),
                    _ => {}
                }
                Flow::Next
            }
            // PUSH / PULL
            4 => {
                let s = &mut self.sm[i];
                let (cond, block) = (op & 0x40 != 0, op & 0x20 != 0);
                if op & 0x80 == 0 {
                    if cond && s.isr_n < s.push_thresh() {
                        return Flow::Next;
                    }
                    if s.rx.len >= s.rx_cap() {
                        self.fdebug |= 1 << i;
                        if block {
                            return Flow::Stall;
                        }
                    } else {
                        let v = s.isr;
                        s.rx.push(v);
                        self.poked = true;
                    }
                    let s = &mut self.sm[i];
                    s.isr = 0;
                    s.isr_n = 0;
                } else {
                    if cond && s.osr_n < s.pull_thresh() {
                        return Flow::Next;
                    }
                    if s.shift & (1 << 17) != 0 && s.osr_n == 0 {
                        return Flow::Next; // autopull already filled it
                    }
                    if s.tx.len == 0 {
                        if block {
                            self.fdebug |= 1 << (24 + i);
                            return Flow::Stall;
                        }
                        s.osr = s.x;
                    } else {
                        s.osr = s.tx.pop();
                        self.poked = true;
                    }
                    self.sm[i].osr_n = 0;
                }
                Flow::Next
            }
            // MOV
            5 => {
                let s = self.sm[i];
                let mut v = match op & 7 {
                    0 => pads.mask(0).rotate_right((s.pinctrl >> 15) & 31),
                    1 => s.x,
                    2 => s.y,
                    5 => {
                        let n = (s.exec & 15) as u8;
                        let level = if s.exec & 0x10 == 0 { s.tx.len } else { s.rx.len };
                        if level < n { u32::MAX } else { 0 }
                    }
                    6 => s.isr,
                    7 => s.osr,
                    _ => 0,
                };
                v = match (op >> 3) & 3 {
                    1 => !v,
                    2 => v.reverse_bits(),
                    _ => v,
                };
                match (op >> 5) & 7 {
                    0 => {
                        let base = s.pinctrl & 31;
                        self.set_out(mask_at(base, (s.pinctrl >> 20) & 63), v.rotate_left(base));
                    }
                    1 => self.sm[i].x = v,
                    2 => self.sm[i].y = v,
                    4 => *exec_next = Some(v as u16),
                    5 => return Flow::Jump(v as u8),
                    6 => {
                        self.sm[i].isr = v;
                        self.sm[i].isr_n = 0;
                    }
                    7 => {
                        self.sm[i].osr = v;
                        self.sm[i].osr_n = 0;
                    }
                    _ => {}
                }
                Flow::Next
            }
            // IRQ
            6 => {
                let n = Self::irq_index(i, op & 31);
                if op & 0x40 != 0 {
                    self.irq &= !(1 << n);
                    return Flow::Next;
                }
                if op & 0x20 != 0 {
                    if !self.sm[i].irq_wait {
                        self.irq |= 1 << n;
                        self.sm[i].irq_wait = true;
                        return Flow::Stall;
                    }
                    if self.irq & (1 << n) != 0 {
                        return Flow::Stall;
                    }
                    self.sm[i].irq_wait = false;
                } else {
                    self.irq |= 1 << n;
                }
                Flow::Next
            }
            // SET
            _ => {
                let v = op & 31;
                let s = self.sm[i];
                let base = (s.pinctrl >> 5) & 31;
                let m = mask_at(base, (s.pinctrl >> 26) & 7);
                match (op >> 5) & 7 {
                    0 => self.set_out(m, v.rotate_left(base)),
                    1 => self.sm[i].x = v,
                    2 => self.sm[i].y = v,
                    4 => self.set_oe(m, v.rotate_left(base)),
                    _ => {}
                }
                Flow::Next
            }
        }
    }

    // ---- registers ----

    fn intr(&self) -> u32 {
        let mut v = ((self.irq & 0xF) as u32) << 8;
        for (i, s) in self.sm.iter().enumerate() {
            v |= ((s.rx.len > 0) as u32) << i;
            v |= ((s.tx.len < s.tx_cap()) as u32) << (4 + i);
        }
        v
    }

    pub fn irq_line(&self, n: usize) -> bool {
        (self.intr() | self.intf[n]) & self.inte[n] != 0
    }

    /// DMA request: 0..=3 TX of state machine n, 4..=7 RX.
    pub fn dreq(&self, n: usize) -> bool {
        let s = &self.sm[n & 3];
        if n < 4 { s.tx.len < s.tx_cap() } else { s.rx.len > 0 }
    }

    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x000 => self.sm.iter().enumerate().map(|(i, s)| (s.enabled as u32) << i).sum(),
            0x004 => {
                let mut v = 0;
                for (i, s) in self.sm.iter().enumerate() {
                    v |= ((s.rx.len >= s.rx_cap()) as u32) << i;
                    v |= ((s.rx.len == 0) as u32) << (8 + i);
                    v |= ((s.tx.len >= s.tx_cap()) as u32) << (16 + i);
                    v |= ((s.tx.len == 0) as u32) << (24 + i);
                }
                v
            }
            0x008 => self.fdebug,
            0x00C => {
                let mut v = 0;
                for (i, s) in self.sm.iter().enumerate() {
                    v |= (s.tx.len as u32).min(15) << (i * 8);
                    v |= (s.rx.len as u32).min(15) << (i * 8 + 4);
                }
                v
            }
            0x020..=0x02C => {
                let s = &mut self.sm[(off - 0x20) / 4];
                if s.rx.len == 0 {
                    0
                } else if peek {
                    s.rx.buf[s.rx.head as usize]
                } else {
                    self.poked = true;
                    s.rx.pop()
                }
            }
            0x030 => self.irq as u32,
            0x03C => self.out,
            0x040 => self.oe,
            0x044 => 0x0020_0404,
            0x0C8..=0x124 => {
                let (i, r) = ((off - 0xC8) / 0x18, (off - 0xC8) % 0x18);
                let s = &self.sm[i];
                match r {
                    0x00 => s.clkdiv,
                    0x04 => s.exec | ((s.stalled_exec.is_some() || s.forced.is_some()) as u32) << 31,
                    0x08 => s.shift,
                    0x0C => s.pc as u32,
                    0x10 => self.mem[s.pc as usize & 31] as u32,
                    _ => s.pinctrl,
                }
            }
            0x128 => self.intr(),
            0x12C => self.inte[0],
            0x130 => self.intf[0],
            0x134 => (self.intr() | self.intf[0]) & self.inte[0],
            0x138 => self.inte[1],
            0x13C => self.intf[1],
            0x140 => (self.intr() | self.intf[1]) & self.inte[1],
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, pads: &mut Pads) {
        let now = pads.now * FP;
        self.poked = true;
        match off {
            0x000 => {
                for i in 0..4 {
                    let s = &mut self.sm[i];
                    let on = val & (1 << i) != 0;
                    if val & (1 << (8 + i)) != 0 || val & (1 << (4 + i)) != 0 {
                        s.next = now;
                    }
                    if val & (1 << (4 + i)) != 0 {
                        // SM_RESTART
                        s.isr = 0;
                        s.isr_n = 0;
                        s.osr_n = 32;
                        s.delay = 0;
                        s.stalled = false;
                        s.stalled_exec = None;
                        s.irq_wait = false;
                    }
                    if on && !s.enabled {
                        s.next = now + FP;
                    }
                    s.enabled = on;
                }
            }
            0x008 => self.fdebug &= !val,
            0x010..=0x01C => {
                let i = (off - 0x10) / 4;
                let s = &mut self.sm[i];
                if s.tx.len < s.tx_cap() {
                    s.tx.push(val);
                } else {
                    self.fdebug |= 1 << (16 + i);
                }
            }
            0x030 => self.irq &= !(val as u8),
            0x034 => self.irq |= val as u8,
            0x048..=0x0C4 => self.mem[(off - 0x48) / 4] = val as u16,
            0x0C8..=0x124 => {
                let (i, r) = ((off - 0xC8) / 0x18, (off - 0xC8) % 0x18);
                match r {
                    0x00 => self.sm[i].clkdiv = val,
                    0x04 => self.sm[i].exec = val & 0x7FFF_FFFF,
                    0x08 => {
                        let s = &mut self.sm[i];
                        if (s.shift ^ val) >> 30 != 0 {
                            s.tx = Fifo8::new();
                            s.rx = Fifo8::new();
                        }
                        s.shift = val;
                    }
                    0x10 => {
                        // Forced instruction: executes at once, even when disabled.
                        let s = &mut self.sm[i];
                        s.stalled_exec = None;
                        s.delay = 0;
                        self.exec(i, val as u16, true, pads);
                        // A forced OUT/MOV EXEC would run on the next clock.
                        if let (false, Some(op)) = (self.sm[i].enabled, self.sm[i].forced.take()) {
                            self.exec(i, op, true, pads);
                        }
                        self.sm[i].delay = 0;
                    }
                    0x14 => self.sm[i].pinctrl = val,
                    _ => {}
                }
            }
            0x12C => self.inte[0] = val & 0xFFF,
            0x130 => self.intf[0] = val & 0xFFF,
            0x138 => self.inte[1] = val & 0xFFF,
            0x13C => self.intf[1] = val & 0xFFF,
            _ => {}
        }
    }
}

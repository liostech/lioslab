//! Bluetooth: H4 framing of HCI packets between a chip and the host, which
//! implements the controller and everything in its radio range.

use crate::{Fifo, Host, BT_RECV, BT_RESET, BT_SEND};

const NEVER: u64 = u64::MAX;
const POLL_US: u64 = 1000;
pub const PACKET_MAX: usize = 1100;

pub struct Hci {
    buf: [u8; PACKET_MAX],
    n: usize,
    out: Fifo<2048>,
    next_poll: u64,
}

impl Hci {
    pub const fn new() -> Hci {
        Hci { buf: [0; PACKET_MAX], n: 0, out: Fifo::new(), next_poll: NEVER }
    }

    /// The chip was reset.
    pub fn reset(&mut self, host: &Host) {
        if self.next_poll != NEVER {
            (host.bt)(BT_RESET, core::ptr::null_mut(), 0);
        }
        *self = Hci::new();
    }

    /// When `poll` next has something to do.
    pub fn next(&self) -> u64 {
        if self.out.is_empty() { self.next_poll } else { NEVER }
    }

    pub fn waiting(&self) -> bool {
        !self.out.is_empty()
    }

    /// A byte for the chip, if there is one.
    pub fn pop(&mut self) -> Option<u8> {
        self.out.pop()
    }

    /// Ask the host for a packet.
    pub fn poll(&mut self, now_us: u64, host: &Host) {
        if now_us < self.next_poll || !self.out.is_empty() {
            return;
        }
        self.next_poll = now_us + POLL_US;
        if self.fetch(host) {
            // There may be more.
            self.next_poll = now_us;
        }
    }

    fn fetch(&mut self, host: &Host) -> bool {
        let mut b = [0u8; PACKET_MAX];
        let n = (host.bt)(BT_RECV, b.as_mut_ptr(), PACKET_MAX as u32) as usize;
        for x in &b[..n.min(PACKET_MAX)] {
            self.out.push(*x);
        }
        n > 0
    }

    /// A byte for a chip that asks whenever it is ready.
    pub fn pull(&mut self, host: &Host) -> Option<u8> {
        if self.out.is_empty() {
            self.fetch(host);
        }
        self.out.pop()
    }

    /// A byte from the chip.
    pub fn put(&mut self, b: u8, now_us: u64, host: &Host) {
        // Commands and data only.
        if self.n == 0 && b != 1 && b != 2 {
            return;
        }
        if self.n == PACKET_MAX {
            self.n = 0;
            return;
        }
        self.buf[self.n] = b;
        self.n += 1;
        let need = match (self.buf[0], self.n) {
            (1, 4..) => 4 + self.buf[3] as usize,
            (2, 5..) => 5 + u16::from_le_bytes([self.buf[3], self.buf[4]]) as usize,
            _ => return,
        };
        if self.n >= need {
            self.n = 0;
            (host.bt)(BT_SEND, self.buf.as_mut_ptr(), need as u32);
            self.next_poll = now_us;
        }
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use std::{sync::Mutex, vec, vec::Vec};

    static SENT: Mutex<Vec<Vec<u8>>> = Mutex::new(Vec::new());

    fn host() -> Host {
        Host {
            bt: |op, buf, len| match op {
                BT_SEND => {
                    // SAFETY: `len` bytes, as promised.
                    SENT.lock().unwrap().push(unsafe { std::slice::from_raw_parts(buf, len as usize) }.to_vec());
                    0
                }
                BT_RECV => {
                    // SAFETY: the buffer is larger.
                    unsafe { core::ptr::copy_nonoverlapping([4u8, 0x0E, 1, 9].as_ptr(), buf, 4) };
                    4
                }
                _ => 0,
            },
            ..Host::NONE
        }
    }

    #[test]
    fn framing() {
        let (h, mut b) = (host(), Hci::new());
        let put = |b: &mut Hci, bytes: &[u8]| bytes.iter().for_each(|x| b.put(*x, 5, &h));
        // Noise, a command without and one with parameters, data, too much data.
        put(&mut b, &[0, 3, 9]);
        put(&mut b, &[1, 3, 0x0C, 0]);
        put(&mut b, &[1, 1, 2, 2, 8, 9]);
        put(&mut b, &[2, 1, 0x20, 3, 0, 7, 7, 7]);
        put(&mut b, &[2, 1, 0x20, 0xFF, 0xFF]);
        put(&mut b, &[0; 2 * PACKET_MAX]);
        put(&mut b, &[1, 3, 0x0C, 0]);
        let sent = SENT.lock().unwrap().clone();
        assert_eq!(sent, [vec![1, 3, 0x0C, 0], vec![1, 1, 2, 2, 8, 9], vec![2, 1, 0x20, 3, 0, 7, 7, 7], vec![1, 3, 0x0C, 0]]);
        // The answer, byte by byte; nothing more is fetched before it is read.
        assert_eq!(b.next(), 5);
        b.poll(4, &h);
        assert!(!b.waiting());
        b.poll(5, &h);
        assert_eq!(b.next(), NEVER);
        b.poll(6, &h);
        assert_eq!((0..5).map(|_| b.pop()).collect::<Vec<_>>(), [Some(4), Some(0x0E), Some(1), Some(9), None]);
        assert_eq!(b.pull(&h), Some(4));
        b.reset(&h);
        assert!(!b.waiting() && b.next() == NEVER);
    }
}

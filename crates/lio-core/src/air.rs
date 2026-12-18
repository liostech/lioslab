//! What a radio can hear: an open access point called "lioslab", one with WPA2
//! whose name the host knows, and a client that joins an access point the chip
//! opens itself.
//!
//! Towards the chip this speaks 802.11 frames (without FCS), towards the host
//! plain Ethernet frames. The handshakes of WPA2 happen in the host, which is
//! told about stations with a security flag. Frames are marked as protected but
//! never encrypted: the key would be applied by the MAC that is emulated anyway.

use crate::{Host, NET_LINK, NET_NAME, NET_RECV, NET_SEND};

pub const FRAME_MAX: usize = 1600;
const SLOTS: usize = 8;

pub const SSID: &[u8] = b"lioslab";
pub const CHANNEL: u8 = 6;
pub const BSSID: [u8; 6] = [0x02, 0x4C, 0x49, 0x4F, 0x00, 0x01];
/// The protected one.
pub const BSSID_WPA: [u8; 6] = [0x02, 0x4C, 0x49, 0x4F, 0x00, 0x11];
/// WPA2, CCMP for everything, a pre-shared key.
const RSN: [u8; 22] = [48, 20, 1, 0, 0, 0x0F, 0xAC, 4, 1, 0, 0, 0x0F, 0xAC, 4, 1, 0, 0, 0x0F, 0xAC, 2, 0, 0];
const EAPOL: [u8; 2] = [0x88, 0x8E];
/// A frame of this type from the host sends its receiver away.
const KICK: [u8; 2] = [0x88, 0x8F];
/// EtherType tag used on `PORT_ESPNOW` envelopes (`[da(6), sa(6), 0x88, 0xFA, action_body...]`).
pub const ESPNOW_TYPE: [u8; 2] = [0x88, 0xFA];
/// Espressif OUI carried in ESP-NOW vendor-specific 802.11 Action frames.
const ESPRESSIF_OUI: [u8; 3] = [0x18, 0xFE, 0x34];
const CLIENT: [u8; 6] = [0x02, 0x4C, 0x49, 0x4F, 0x00, 0x03];
const BROADCAST: [u8; 6] = [0xFF; 6];
/// 100 time units of 1024 microseconds.
const BEACON_US: u64 = 102_400;
/// How often the host is asked for frames.
const POLL_US: u64 = 1000;

/// The chip is a station of the access point above.
pub const PORT_STA: u32 = 0;
/// The chip is an access point itself.
pub const PORT_AP: u32 = 1;
/// Connectionless peer-to-peer ESP-NOW (802.11 Vendor-Specific Action frames).
pub const PORT_ESPNOW: u32 = 3;

#[derive(Clone, Copy)]
struct Slot {
    len: usize,
    port: u32,
    data: [u8; FRAME_MAX],
}

#[derive(Clone, Copy, PartialEq)]
enum Join {
    No,
    Auth,
    Assoc,
    Yes,
}

pub struct Air {
    q: [Slot; SLOTS],
    head: usize,
    count: usize,
    next_beacon: u64,
    next_poll: u64,
    seq: u16,
    /// Station associated with one of our access points, and which.
    sta: Option<[u8; 6]>,
    sta_wpa: bool,
    /// Name of the protected access point.
    wpa: [u8; 32],
    wpa_len: usize,
    /// Packet number of protected frames.
    pn: u64,
    /// The chip's access point wants a password.
    ap_wpa: bool,
    /// Access point of the chip our client is joining.
    ap: [u8; 6],
    ssid: [u8; 32],
    ssid_len: usize,
    join: Join,
    retry: u64,
}

fn mac(f: &[u8], at: usize) -> [u8; 6] {
    let mut m = [0; 6];
    m.copy_from_slice(&f[at..at + 6]);
    m
}

/// Tell the host; with a name if a handshake is due.
fn linked(host: &Host, port: u32, peer: &[u8; 6], name: &[u8]) {
    let mut m = [0; 38];
    m[..6].copy_from_slice(peer);
    m[6..6 + name.len()].copy_from_slice(name);
    (host.net)(NET_LINK, port, m.as_mut_ptr(), 6 + name.len() as u32);
}

struct Out<'a> {
    d: &'a mut [u8; FRAME_MAX],
    n: usize,
}

impl Out<'_> {
    fn put(&mut self, b: &[u8]) {
        if self.n + b.len() <= FRAME_MAX {
            self.d[self.n..self.n + b.len()].copy_from_slice(b);
            self.n += b.len();
        }
    }
    fn head(&mut self, fc: u16, a1: &[u8; 6], a2: &[u8; 6], a3: &[u8; 6], seq: u16) {
        self.put(&fc.to_le_bytes());
        self.put(&[0, 0]);
        self.put(a1);
        self.put(a2);
        self.put(a3);
        self.put(&(seq << 4).to_le_bytes());
    }
    fn rates(&mut self) {
        // 1, 2, 5.5, 11 (basic), 6, 9, 12, 18; 24, 36, 48, 54 Mbit/s.
        self.put(&[1, 8, 0x82, 0x84, 0x8B, 0x96, 12, 18, 24, 36]);
        self.put(&[50, 4, 48, 72, 96, 108]);
    }
}

impl Air {
    pub const fn new() -> Air {
        Air {
            q: [Slot { len: 0, port: 0, data: [0; FRAME_MAX] }; SLOTS],
            head: 0,
            count: 0,
            next_beacon: 0,
            next_poll: 0,
            seq: 0,
            sta: None,
            sta_wpa: false,
            wpa: [0; 32],
            wpa_len: 0,
            pn: 0,
            ap_wpa: false,
            ap: [0; 6],
            ssid: [0; 32],
            ssid_len: 0,
            join: Join::No,
            retry: 0,
        }
    }

    pub fn reset(&mut self, host: &Host) {
        if self.sta.is_some() {
            (host.net)(NET_LINK, PORT_STA, core::ptr::null_mut(), 0);
        }
        if self.join == Join::Yes {
            (host.net)(NET_LINK, PORT_AP, core::ptr::null_mut(), 0);
        }
        self.count = 0;
        self.sta = None;
        self.join = Join::No;
        self.next_beacon = 0;
        self.next_poll = 0;
        self.retry = 0;
    }

    fn push(&mut self, port: u32, fill: impl FnOnce(&mut Out, u16)) {
        if self.count == SLOTS {
            return;
        }
        self.seq = self.seq + 1 & 0xFFF;
        let seq = self.seq;
        let s = &mut self.q[(self.head + self.count) % SLOTS];
        let mut o = Out { d: &mut s.data, n: 0 };
        fill(&mut o, seq);
        s.len = o.n;
        s.port = port;
        self.count += 1;
    }

    /// The frame that is on the air now, and who it is for.
    pub fn front(&self) -> Option<(u32, &[u8])> {
        let s = &self.q[self.head];
        (self.count > 0).then(|| (s.port, &s.data[..s.len]))
    }
    pub fn pop(&mut self) {
        self.head = (self.head + 1) % SLOTS;
        self.count -= 1;
    }
    pub fn empty(&self) -> bool {
        self.count == 0
    }

    /// When `poll` wants to be called next.
    pub fn next(&self) -> u64 {
        self.next_beacon.min(self.next_poll)
    }

    pub fn poll(&mut self, now_us: u64, host: &Host) {
        if now_us >= self.next_beacon {
            self.next_beacon = now_us / BEACON_US * BEACON_US + BEACON_US;
            self.wpa_len = ((host.net)(NET_NAME, 0, self.wpa.as_mut_ptr(), 32) as usize).min(32);
            self.announce(now_us, 0x0080, &BROADCAST, false);
            self.announce(now_us, 0x0080, &BROADCAST, true);
        }
        if now_us >= self.next_poll {
            self.next_poll = now_us + POLL_US;
            // Poll even when unassociated so connectionless ESP-NOW frames can be delivered in STA/AP mode.
            while self.count < SLOTS {
                let mut eth = [0u8; FRAME_MAX];
                let r = (host.net)(NET_RECV, 0, eth.as_mut_ptr(), 1514);
                let (len, port) = ((r & 0xFFFF) as usize, r >> 16);
                if !(14..=1514).contains(&len) {
                    break;
                }
                self.from_host(port, &eth[..len], host);
            }
        }
    }

    /// Beacon or probe response.
    fn announce(&mut self, now_us: u64, fc: u16, to: &[u8; 6], wpa: bool) {
        let name = self.wpa;
        let (ssid, bssid) = if wpa { (&name[..self.wpa_len], BSSID_WPA) } else { (SSID, BSSID) };
        if ssid.is_empty() {
            return;
        }
        self.push(PORT_STA, |o, seq| {
            o.head(fc, to, &bssid, &bssid, seq);
            o.put(&now_us.to_le_bytes());
            // Interval of 100 units; short slots, privacy.
            o.put(&[100, 0, if wpa { 0x11 } else { 0x01 }, 0x04]);
            o.put(&[0, ssid.len() as u8]);
            o.put(ssid);
            o.rates();
            o.put(&[3, 1, CHANNEL]);
            if fc == 0x0080 {
                o.put(&[5, 4, 0, 1, 0, 0]);
            }
            o.put(&[42, 1, 0]);
            if wpa {
                o.put(&RSN);
            }
        });
    }

    fn from_host(&mut self, port: u32, eth: &[u8], host: &Host) {
        let (da, sa) = (mac(eth, 0), mac(eth, 6));
        let kind = [eth[12], eth[13]];
        if port == PORT_ESPNOW {
            if kind != ESPNOW_TYPE || eth.len() <= 14 {
                return;
            }
            let action = &eth[14..];
            let rx_port = if self.ap != [0; 6] && da == self.ap { PORT_AP } else { PORT_STA };
            self.push(rx_port, |o, seq| {
                o.head(0x00D0, &da, &sa, &BROADCAST, seq);
                o.put(action);
            });
            return;
        }
        if kind == KICK {
            let bssid = self.bssid();
            self.push(PORT_STA, |o, seq| {
                o.head(0x00C0, &da, &bssid, &bssid, seq);
                o.put(&[15, 0]);
            });
            self.unlink(host);
            return;
        }
        self.pn += 1;
        let pn = self.pn.to_le_bytes();
        let secure = kind != EAPOL && if port == PORT_STA { self.sta_wpa } else { self.ap_wpa };
        // The group key has number 1.
        let key = if port == PORT_STA && da[0] & 1 != 0 { 0x60 } else { 0x20 };
        let body = |o: &mut Out| {
            if secure {
                o.put(&[pn[0], pn[1], 0, key, pn[2], pn[3], pn[4], pn[5]]);
            }
            o.put(&[0xAA, 0xAA, 3, 0, 0, 0]);
            o.put(&eth[12..]);
            if secure {
                o.put(&[0; 8]);
            }
        };
        let protect = if secure { 0x4000 } else { 0 };
        match port {
            PORT_STA if self.sta.is_some() => {
                let bssid = self.bssid();
                self.push(port, |o, seq| {
                    o.head(0x0208 | protect, &da, &bssid, &sa, seq);
                    body(o);
                });
            }
            PORT_AP if self.join == Join::Yes => {
                let ap = self.ap;
                self.push(port, |o, seq| {
                    o.head(0x0108 | protect, &ap, &CLIENT, &da, seq);
                    body(o);
                });
            }
            _ => {}
        }
    }

    /// The chip sent a frame.
    pub fn sent(&mut self, f: &[u8], now_us: u64, host: &Host) {
        if f.len() < 24 {
            return;
        }
        let fc = u16::from_le_bytes([f[0], f[1]]);
        let (a1, a2, a3) = (mac(f, 4), mac(f, 10), mac(f, 16));
        let body = &f[24..];
        let ours = a1 == BSSID || a1 == BSSID_WPA && self.wpa_len != 0;
        let wpa = a1 == BSSID_WPA;
        match fc & 0xFC {
            // Probe request, for everyone or for us.
            0x40 => {
                for wpa in [false, true] {
                    let (ssid, bssid) = if wpa { (&self.wpa[..self.wpa_len], BSSID_WPA) } else { (SSID, BSSID) };
                    let wanted = body.len() >= 2 && {
                        let n = body[1] as usize;
                        n == 0 || body.get(2..2 + n) == Some(ssid)
                    };
                    if wanted && (a1 == BROADCAST || a1 == bssid) {
                        self.announce(now_us, 0x0050, &a2, wpa);
                    }
                }
            }
            // Authentication.
            0xB0 if ours && body.len() >= 6 => {
                // Open system only.
                let status = if body[0] == 0 && body[1] == 0 { 0 } else { 13 };
                let alg = [body[0], body[1]];
                self.push(PORT_STA, |o, seq| {
                    o.head(0x00B0, &a2, &a1, &a1, seq);
                    o.put(&alg);
                    o.put(&[2, 0, status, 0]);
                });
            }
            // Association and reassociation.
            0x00 | 0x20 if ours => {
                self.sta = Some(a2);
                self.sta_wpa = wpa;
                self.pn = 0;
                let reply = if fc & 0xFC == 0 { 0x0010 } else { 0x0030 };
                self.push(PORT_STA, |o, seq| {
                    o.head(reply, &a2, &a1, &a1, seq);
                    o.put(&[if wpa { 0x11 } else { 0x01 }, 0x04, 0, 0, 0x01, 0xC0]);
                    o.rates();
                });
                let (name, n) = (self.wpa, if wpa { self.wpa_len } else { 0 });
                linked(host, PORT_STA, &a2, &name[..n]);
            }
            // Disassociation, deauthentication.
            0xA0 | 0xC0 => {
                if ours && wpa == self.sta_wpa && self.sta == Some(a2) {
                    self.unlink(host);
                }
                if a2 == self.ap && self.join != Join::No && (a1 == CLIENT || a1 == BROADCAST) {
                    self.leave(host);
                }
            }
            // Beacon of the chip's own access point.
            0x80 => self.heard_ap(a2, body, now_us),
            0xB0 if a1 == CLIENT && a2 == self.ap && self.join == Join::Auth => {
                if body.get(2..6) == Some(&[2, 0, 0, 0]) {
                    self.join = Join::Assoc;
                    self.retry = now_us + 200_000;
                    self.associate();
                }
            }
            0x10 if a1 == CLIENT && a2 == self.ap && self.join == Join::Assoc => {
                if body.get(2..4) == Some(&[0, 0]) {
                    self.join = Join::Yes;
                    self.pn = 0;
                    let n = if self.ap_wpa { self.ssid_len } else { 0 };
                    linked(host, PORT_AP, &self.ap, &self.ssid[..n]);
                }
            }
            // Data, plain or with QoS.
            0x08 | 0x88 => {
                let body = if fc & 0x80 != 0 { body.get(2..).unwrap_or(&[]) } else { body };
                // In a protected frame, what the MAC would have encrypted.
                let secure = fc & 0x4000 != 0;
                let body = if secure { body.get(8..).unwrap_or(&[]) } else { body };
                if body.len() < 8 || body[..3] != [0xAA, 0xAA, 3] {
                    return;
                }
                let (port, da, sa) = match fc & 0x300 {
                    0x100 if ours && wpa == self.sta_wpa && self.sta == Some(a2) => (PORT_STA, a3, a2),
                    0x200 if a2 == self.ap && self.join == Join::Yes => (PORT_AP, a1, a3),
                    _ => return,
                };
                let payload = &body[6..];
                let expect = if port == PORT_STA { self.sta_wpa } else { self.ap_wpa };
                if expect && !secure && payload[..2] != EAPOL {
                    return;
                }
                let mut eth = [0u8; FRAME_MAX];
                let n = 12 + payload.len();
                if n > 1514 {
                    return;
                }
                eth[..6].copy_from_slice(&da);
                eth[6..12].copy_from_slice(&sa);
                eth[12..n].copy_from_slice(payload);
                (host.net)(NET_SEND, port, eth.as_mut_ptr(), n as u32);
            }
            // IEEE 802.11 Management Action / Action No Ack (ESP-NOW vendor-specific frames).
            0xD0 | 0xE0 => {
                let secure = fc & 0x4000 != 0;
                let action = if secure {
                    if body.len() <= 16 {
                        return;
                    }
                    &body[8..body.len() - 8]
                } else {
                    body
                };
                if action.len() < 14 || action[0] != 0x7F || action[1..4] != ESPRESSIF_OUI {
                    return;
                }
                let n = 14 + action.len();
                if n > 1514 {
                    return;
                }
                let mut eth = [0u8; FRAME_MAX];
                eth[..6].copy_from_slice(&a1);
                eth[6..12].copy_from_slice(&a2);
                eth[12..14].copy_from_slice(&ESPNOW_TYPE);
                eth[14..n].copy_from_slice(action);
                (host.net)(NET_SEND, PORT_ESPNOW, eth.as_mut_ptr(), n as u32);
            }
            _ => {}
        }
    }

    fn bssid(&self) -> [u8; 6] {
        if self.sta_wpa { BSSID_WPA } else { BSSID }
    }

    fn unlink(&mut self, host: &Host) {
        if self.sta.take().is_some() {
            (host.net)(NET_LINK, PORT_STA, core::ptr::null_mut(), 0);
        }
    }

    fn leave(&mut self, host: &Host) {
        if self.join == Join::Yes {
            (host.net)(NET_LINK, PORT_AP, core::ptr::null_mut(), 0);
        }
        self.join = Join::No;
    }

    /// Join the first access point the chip announces.
    fn heard_ap(&mut self, bssid: [u8; 6], body: &[u8], now_us: u64) {
        if self.join == Join::Yes || now_us < self.retry || body.len() < 14 {
            return;
        }
        self.ap = bssid;
        self.ap_wpa = body[10] & 0x10 != 0;
        self.join = Join::Auth;
        self.retry = now_us + 500_000;
        // Remember the name for the association request.
        let n = (body[13] as usize).min(32);
        if let Some(name) = body.get(14..14 + n) {
            self.ssid[..n].copy_from_slice(name);
            self.ssid_len = n;
        }
        self.push(PORT_AP, |o, seq| {
            o.head(0x00B0, &bssid, &CLIENT, &bssid, seq);
            o.put(&[0, 0, 1, 0, 0, 0]);
        });
    }

    fn associate(&mut self) {
        let (ap, name, n, wpa) = (self.ap, self.ssid, self.ssid_len, self.ap_wpa);
        self.push(PORT_AP, |o, seq| {
            o.head(0x0000, &ap, &CLIENT, &ap, seq);
            o.put(&[if wpa { 0x11 } else { 0x01 }, 0x04, 10, 0]);
            o.put(&[0, n as u8]);
            o.put(&name[..n]);
            o.rates();
            if wpa {
                o.put(&RSN);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::sync::atomic::{AtomicUsize, Ordering};

    static mut TX_BUF: [u8; FRAME_MAX] = [0; FRAME_MAX];
    static TX_LEN: AtomicUsize = AtomicUsize::new(0);
    static TX_PORT: AtomicUsize = AtomicUsize::new(0);
    static mut RX_BUF: [u8; FRAME_MAX] = [0; FRAME_MAX];
    static RX_LEN: AtomicUsize = AtomicUsize::new(0);

    fn mock_net(op: u32, port: u32, ptr: *mut u8, len: u32) -> u32 {
        match op {
            NET_SEND => {
                let n = (len as usize).min(FRAME_MAX);
                unsafe {
                    core::ptr::copy_nonoverlapping(ptr, core::ptr::addr_of_mut!(TX_BUF) as *mut u8, n);
                }
                TX_PORT.store(port as usize, Ordering::SeqCst);
                TX_LEN.store(n, Ordering::SeqCst);
                0
            }
            NET_RECV => {
                let n = RX_LEN.swap(0, Ordering::SeqCst);
                if n == 0 {
                    return 0;
                }
                let take = n.min(len as usize);
                unsafe {
                    core::ptr::copy_nonoverlapping(core::ptr::addr_of!(RX_BUF) as *const u8, ptr, take);
                }
                (take as u32) | (PORT_ESPNOW << 16)
            }
            _ => 0,
        }
    }

    #[test]
    fn espnow_tx_and_rx_work_without_ap_association() {
        let mut air = Air::new();
        let mut host = Host::NONE;
        host.net = mock_net;

        // Build an IEEE 802.11 Vendor-Specific Action Frame (ESP-NOW broadcast "hi")
        let mut frame = [0u8; 64];
        frame[0..2].copy_from_slice(&0x00D0u16.to_le_bytes()); // Action frame
        frame[4..10].copy_from_slice(&BROADCAST);
        frame[10..16].copy_from_slice(&[0x24, 0x0A, 0xC4, 0x00, 0x01, 0x10]);
        frame[16..22].copy_from_slice(&BROADCAST);
        let action: &[u8] = &[
            0x7F, 0x18, 0xFE, 0x34, // Vendor-Specific Action + Espressif OUI
            0x01, 0x02, 0x03, 0x04, // Random value
            0xDD, 0x07, 0x18, 0xFE, 0x34, 0x04, 0x01, b'h', b'i', // ESP-NOW IE v1 + "hi"
        ];
        frame[24..24 + action.len()].copy_from_slice(action);

        TX_LEN.store(0, Ordering::SeqCst);
        air.sent(&frame[..24 + action.len()], 5_000, &host);

        assert_eq!(TX_PORT.load(Ordering::SeqCst) as u32, PORT_ESPNOW);
        let tx_len = TX_LEN.load(Ordering::SeqCst);
        assert_eq!(tx_len, 14 + action.len());
        let tx_copy = unsafe { TX_BUF[..tx_len].to_vec() };
        assert_eq!(&tx_copy[0..6], &BROADCAST);
        assert_eq!(&tx_copy[12..14], &ESPNOW_TYPE);
        assert_eq!(&tx_copy[14..], action);

        // Now inject an ESP-NOW packet from a virtual peer while unassociated
        let mut rx_env = [0u8; 64];
        rx_env[0..6].copy_from_slice(&[0x24, 0x0A, 0xC4, 0x00, 0x01, 0x10]);
        rx_env[6..12].copy_from_slice(&[0x02, 0x4C, 0x49, 0x4F, 0x00, 0xE0]);
        rx_env[12..14].copy_from_slice(&ESPNOW_TYPE);
        rx_env[14..14 + action.len()].copy_from_slice(action);
        unsafe {
            RX_BUF[..14 + action.len()].copy_from_slice(&rx_env[..14 + action.len()]);
        }
        RX_LEN.store(14 + action.len(), Ordering::SeqCst);

        // Drain initial beacon first so RX queue has our injected Action frame
        air.poll(10_000, &host);
        let mut saw_action = false;
        while let Some((port, f)) = air.front() {
            if f.len() >= 24 && u16::from_le_bytes([f[0], f[1]]) == 0x00D0 {
                assert_eq!(port, PORT_STA);
                assert_eq!(&f[10..16], &[0x02, 0x4C, 0x49, 0x4F, 0x00, 0xE0]);
                assert_eq!(&f[24..], action);
                saw_action = true;
            }
            air.pop();
        }
        assert!(saw_action, "expected injected ESP-NOW 802.11 Action frame on RX queue");
    }
}

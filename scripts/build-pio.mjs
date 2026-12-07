// Makes apps/web/public/pio/<board>.squashfs: Alpine Linux with PlatformIO and
// the board's toolchain, which the page boots in unkernel to compile sketches.
//
//   node --experimental-strip-types scripts/build-pio.mjs <board> [from]
//
//   board: esp32, esp32c3, esp32s3, pico, bluepill
//   from: root, packages, stage, warm, ahead, pack; or restore: what an image made before holds, then ahead
//
// Everything is done inside the emulated Linux, with no folder of this computer
// mounted in it. It downloads about 1 GB, and works in target/pio/<board>.

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../apps/web/src/pio/client.ts";
import { recipeOf } from "../apps/web/src/pio/recipe.ts";
import { createKernel, fetchDistro } from "unkernel/node";

const PLATFORMIO = "6.2.0";
const root = fileURLToPath(new URL("..", import.meta.url));
const ESPRESSIF = "espressif32@8.0.0";
const RASPBERRY = "https://github.com/maxgerhardt/platform-raspberrypi.git#caa384ac0e15195c163f0e69dcb153aae781e0b6";
const PICO_CORE = "https://github.com/earlephilhower/arduino-pico/releases/download/6.4.0/rp2040-6.4.0.zip";
const wrap = () => `build_flags = ${readFileSync(`${root}firmware/lib/lioslab_bt.flags`, "utf8").trim()}\n`;
const list = (names) => names.split(" ").map((n) => `#include <${n}.h>`).join("\n");
const NET = "WiFi WebServer HTTPClient HTTPUpdate NetworkClientSecure WiFiUdp ESPmDNS DNSServer AsyncUDP ArduinoOTA NetBIOS WiFiProv";
const STORE = "Wire SPI EEPROM Preferences FS SPIFFS LittleFS FFat SD Ticker Update ESP_I2S";
const BLE = "BLEDevice BLEServer BLEUtils BLE2902";

// `warm`: sketches whose objects the image carries, so that only the person's own files are left to compile.
const ALL = {
  esp32: {
    ini: `platform = ${ESPRESSIF}\nboard = esp32dev\n${wrap()}`, bt: true, unused: ["esp32s2*", "esp32s3*", "esp32-psram"], drop: "xtensa-esp32s*", riscv: false,
    warm: ["", list(NET), list(`${STORE} SD_MMC`), list(BLE), list("BluetoothSerial")],
  },
  esp32c3: {
    ini: `platform = ${ESPRESSIF}\nboard = esp32-c3-devkitm-1\n${wrap()}`, bt: true, unused: [], riscv: true,
    warm: ["", list(NET), list(STORE), list(BLE)],
  },
  esp32s3: {
    // As arduino-cli has it: 4 MB of flash, and Serial on the pins.
    ini: `platform = ${ESPRESSIF}\nboard = esp32-s3-devkitc-1\nboard_upload.flash_size = 4MB\nboard_upload.maximum_size = 1310720\nboard_build.partitions = default.csv\n${wrap()}`, bt: true, unused: ["esp32s2*", "esp32-psram"], drop: "xtensa-esp32s2*", riscv: false,
    warm: ["", list(NET), list(`${STORE} SD_MMC`), list(BLE)],
  },
  pico: {
    ini: `platform = ${RASPBERRY}\nboard = rpipico\nboard_build.core = earlephilhower\nplatform_packages = framework-arduinopico@${PICO_CORE}\n`, git: true, glibc: true,
    warm: ["", list("Wire SPI Servo EEPROM LittleFS SoftwareSerial")],
  },
  bluepill: {
    ini: "platform = ststm32@20.1.0\nboard = bluepill_f103c8\n", glibc: true,
    warm: ["", list("Wire SPI Servo EEPROM SoftwareSerial IWatchdog")],
  },
};
const board = process.argv[2];
const B = Object.hasOwn(ALL, board ?? "") ? ALL[board] : null;
if (!B) throw new Error(`boards: ${Object.keys(ALL).join(", ")}`);
const work = `${root}target/pio/${board}/`;
const out = `${root}apps/web/public/pio/`;
const STAGES = ["root", "packages", "stage", "warm", "ahead", "pack"];
const restore = process.argv[3] === "restore";
const first = STAGES.indexOf(restore ? "ahead" : (process.argv[3] ?? "root"));
if (first < 0) throw new Error(`stages: ${STAGES.join(", ")}`);

mkdirSync(work, { recursive: true });
mkdirSync(out, { recursive: true });
const sparse = (path, size) => {
  const fd = openSync(path, "w");
  ftruncateSync(fd, size);
  closeSync(fd);
};
if (!existsSync(`${work}work.img`)) sparse(`${work}work.img`, 16 * 2 ** 30);
rmSync(`${work}out.img`, { force: true });
sparse(`${work}out.img`, 4 * 2 ** 30);

const vm = await createKernel({
  worker: true, cpus: 4, memoryMiB: 3072, distro: await fetchDistro("alpine", { cacheDir: `${work}cache` }),
  net: { kind: "net", backend: { kind: "direct" } },
  disks: [{ kind: "file", path: `${work}work.img` }, { kind: "file", path: `${work}out.img` }, ...(restore ? [{ kind: "file", path: `${out}${board}.squashfs`, readOnly: true }] : [])],
});

async function sh(name, script, quiet = false) {
  const t = performance.now();
  const r = await vm.exec("sh", ["-s"], { user: "root", input: `set -e\n${script}` });
  console.log(`== ${name}: ${((performance.now() - t) / 1000).toFixed(1)} s`);
  if (quiet && !r.exitCode) return r.stdout;
  const said = (r.stdout + r.stderr).trim().split("\n").slice(-(r.exitCode ? 40 : 12)).join("\n");
  if (said) console.log(said);
  if (r.exitCode) throw new Error(`${name} failed with ${r.exitCode}`);
}

const IN = `
enter() { # root, script
  for d in proc dev sys; do mkdir -p $1/$d; mountpoint -q $1/$d || mount --rbind /$d $1/$d; done
  chroot $1 /usr/bin/env -i HOME=/root TERM=dumb LANG=C.UTF-8 PATH=/opt/pio/bin:/usr/bin:/bin:/usr/sbin:/sbin \\
    PLATFORMIO_CORE_DIR=/opt/platformio PLATFORMIO_SETTING_ENABLE_TELEMETRY=no PLATFORMIO_SETTING_CHECK_PLATFORMIO_INTERVAL=36500 PLATFORMIO_NO_ANSI=true \\
    sh -e -c "$2"
}
leave() { for d in proc dev sys; do umount -l $1/$d 2>/dev/null || true; done; }
`;

// Debian's C library, for compilers that Alpine's own one, and gcompat, cannot run.
const GLIBC = `apk add -q xz
rm -rf /w/deb && mkdir -p /w/deb/out && cd /w/deb
wget -q https://deb.debian.org/debian/dists/trixie/main/binary-arm64/Packages.xz
xz -d Packages.xz
for p in libc6 libstdc++6 libgcc-s1 zlib1g; do
  awk -v p="$p" 'BEGIN { RS = ""; FS = "\\n" } $1 == "Package: " p { for (i = 1; i <= NF; i++) { if ($i ~ /^Filename: /) f = substr($i, 11); if ($i ~ /^SHA256: /) h = substr($i, 9) } print h, f; exit }' Packages > found
  read hash path < found
  wget -q -O p.deb "https://deb.debian.org/debian/$path"
  echo "$hash  p.deb" | sha256sum -c - >/dev/null
  ar x p.deb && tar -xJf data.tar.xz -C out && rm -f p.deb *.tar.xz
done
mkdir -p /w/root/usr/lib/aarch64-linux-gnu
cp -a out/usr/lib/aarch64-linux-gnu/*.so* /w/root/usr/lib/aarch64-linux-gnu/
cp -L out/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1 /w/root/lib/ld-linux-aarch64.so.1
cd / && rm -rf /w/deb
`;

const ini = `[platformio]
default_envs = ${board}
build_cache_dir = /opt/build-cache

[env:${board}]
framework = arduino
${B.ini}`;
const bt = B.bt ? readFileSync(`${root}firmware/lib/lioslab_bt.c`, "utf8") : "";
const file = (path, text) => `cat > ${path} <<'LIOSLAB_END'\n${text}\nLIOSLAB_END\n`;
const WARM = B.warm;

try {
  await sh("disk", `grep -q community /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories
apk add -q e2fsprogs squashfs-tools binutils findutils
blkid /dev/wdb | grep -q ext4 || mkfs.ext4 -q /dev/wdb
mkdir -p /w && mount /dev/wdb /w && df -h /w`);
  if (first <= 0) {
    await sh("root", `${IN}
rm -rf /w/root && mkdir -p /w/root/etc/apk
cp -r /etc/apk/keys /w/root/etc/apk/
r=$(sed -n 's#/main$##p' /etc/apk/repositories | head -1)
printf '%s/main\\n%s/community\\n' $r $r > /w/root/etc/apk/repositories
apk add -q --root /w/root --initdb busybox busybox-binsh musl-utils python3 py3-pip${B.glibc ? "" : " gcompat"} libstdc++ ca-certificates-bundle${B.git ? " git" : ""}
cp /etc/resolv.conf /w/root/etc/
${B.glibc ? GLIBC : ""}
mkdir -p /w/root/tmp /w/root/root
enter /w/root 'python3 -m venv /opt/pio && pip install -q --disable-pip-version-check platformio==${PLATFORMIO} && pio --version && pip freeze'
leave /w/root`);
  }
  if (first <= 1) {
    await sh("packages", `${IN}
mkdir -p /w/root/opt/project/src
${file("/w/root/opt/project/platformio.ini", ini)}
enter /w/root 'cd /opt/project && pio pkg install -e ${board} >/tmp/log 2>&1 || { tail -40 /tmp/log; exit 1; }; pio pkg list'
leave /w/root
du -sh /w/root/opt/platformio/packages/* /w/root/opt/pio`);
  }
  if (first <= 2) {
    await sh("stage", `${IN}
leave /w/stage; rm -rf /w/stage; cp -al /w/root /w/stage
cd /w/stage
P=opt/platformio/packages
# Only PlatformIO looks that they are there.
for p in ${B.riscv === false ? "$P/toolchain-riscv32-esp " : ""}${B.riscv === true ? "$P/toolchain-xtensa-esp* " : ""}$P/tool-*gdb* $P/tool-openocd*; do
  [ -d $p ] && find $p -mindepth 1 -maxdepth 1 ! -name package.json ! -name .piopm ! -name tools.json -exec rm -rf {} +
done
T=$(ls -d $P/toolchain-*)
for d in $T; do
  rm -rf $d/share $d/lib/*.py
${(B.unused ?? []).map((n) => `  find $d -depth -type d -name '${n}' -exec rm -rf {} +`).join("\n")}
  find $d -type f \\( -name f951 -o -name 'lto1' -o -name lto-dump -o -name 'cc1obj*' -o -name '*-lto-dump*' -o -name '*gdb*' -o -name '*gcov*'${B.drop ? ` -o -name '${B.drop}'` : ""} \\) -delete
done
find $P/framework-* -depth -type d \\( -name examples -o -name docs -o -name '.github' -o -name .git \\) -exec rm -rf {} +
find opt/platformio -depth -type d -name .cache -exec rm -rf {} +
rm -rf opt/pio/lib/python*/site-packages/pip usr/lib/python*/ensurepip usr/lib/python*/test usr/lib/python*/idlelib var/cache/apk
# In place it would change the hard-linked original as well.
find $T $(ls -d $P/tool-esptool* 2>/dev/null) -type f -size +100k | while read f; do
  case $(head -c 20 $f | od -An -tx1 | tr -d ' \\n') in 7f454c46*b700*) strip -o $f.s $f 2>/dev/null && chmod 755 $f.s && touch -r $f $f.s && mv $f.s $f || rm -f $f.s;; esac
done
du -sh /w/stage $P/* opt/pio usr | sort -h
find $T -type f -size +3000k -exec du -h {} + | sort -h | tail -30`);
  }
  if (first <= 3) {
    for (const [i, includes] of WARM.entries()) {
      await sh(`warm ${i}`, `${IN}
P=/w/stage/opt/project
mkdir -p $P/src
rm -f $P/src/*
${file("$P/platformio.ini", ini)}
${B.bt ? file("$P/src/lioslab_bt.c", bt) : ""}
${file("$P/src/sketch.cpp", `#include <Arduino.h>\n${includes}\nvoid setup() {}\nvoid loop() {}`)}
enter /w/stage 'cd /opt/project && unshare -n pio run -e ${board} -j 4 2>&1 | tail -25; ls -la .pio/build/${board}/firmware.*'
leave /w/stage`);
    }
    await sh("compiled Python", `${IN}
enter /w/stage 'python3 -m compileall -q -j 4 /usr/lib/python3* /opt/pio /opt/platformio/packages/tool-scons /opt/platformio/platforms >/dev/null 2>&1 || true'
leave /w/stage
du -sh /w/stage/opt/* /w/stage`);
  }
  if (restore) {
    await sh("restore", `rm -rf /w/stage; mkdir -p /old /w/stage
mount -t squashfs -o ro /dev/wdd /old
cp -a /old/. /w/stage/
umount /old
mkdir -p /w/stage/proc /w/stage/dev /w/stage/sys /w/stage/tmp`);
  }
  if (first <= 4) {
    await sh("debug information", `cd /w/stage
P=opt/platformio/packages
# The libraries of the chip's maker: nobody debugs those here, and the linker reads all of it.
for d in $P/framework-arduinoespressif32-*libs; do
  [ -d $d ] || continue
  S=$(ls $P/toolchain-*/bin/*-strip | grep -E '${B.riscv === true ? "riscv" : "xtensa-esp"}' | grep -v gdb | head -1)
  find $d -name '*.a' | while read f; do cp -p $f $f.s && chroot /w/stage /$S -g -p /$f.s && touch -r $f $f.s && mv $f.s $f || rm -f $f.s; done
done
du -sh $P`);
    // The commands for a plain sketch, and Arduino.h compiled for them.
    // Never the same text: the builder keeps what it made.
    let n = Date.now() % 1e6;
    const plain = () => `${file("/w/stage/opt/project/platformio.ini", ini)}
rm -f /w/stage/opt/project/src/*.cpp /w/stage/opt/project/.pio/build/*/firmware.* /w/stage/opt/project/.pio/build/*/src/sketch.cpp.o
${file("/w/stage/opt/project/src/sketch.cpp", `#include <Arduino.h>\nvoid setup() { Serial.begin(115200); }\nvoid loop() { Serial.println(millis() + ${n++}); delay(10); }`)}`;
    const log = await sh("commands", `${IN}
${plain()}
enter /w/stage 'cd /opt/project && unshare -n pio run -e ${board} -v 2>&1' || { leave /w/stage; exit 1; }
leave /w/stage`, true);
    const recipe = recipeOf(log, ["src/sketch.cpp"]);
    if (!recipe) throw new Error(`no commands in the output:\n${log.slice(-3000)}`);
    const main = recipe.compile["src/sketch.cpp"];
    const script = (lines) => lines.join("\n");
    recipe.ahead = "/opt/ahead/Arduino.h";
    await sh("Arduino.h", `${IN}
mkdir -p /w/stage/opt/ahead
${file("/w/stage/opt/ahead/Arduino.h", "#include <Arduino.h>")}
${file("/w/stage/opt/ahead/make.sh", script(["set -e", TOOLS, "cd /opt/project", main.replace(/ -o \S+ -c /, " -o /opt/ahead/Arduino.h.gch -x c++-header -c ").replace(/ src\/sketch\.cpp$/, " /opt/ahead/Arduino.h")]))}
${file("/w/stage/opt/ahead/go.sh", script(["set -e", TOOLS, "cd /opt/project", main.replace(" -c ", " -include /opt/ahead/Arduino.h -c "), ...recipe.finish]))}
enter /w/stage 'sh /opt/ahead/make.sh' || { leave /w/stage; exit 1; }
leave /w/stage
ls -la /w/stage/opt/ahead`);
    // What is read for it, and what PlatformIO itself reads: the image begins with those.
    await sh("what is read", `${IN}
mount -o remount,strictatime /w
rm -f /w/hot /w/warm; touch /w/mark; sleep 2
enter /w/stage 'sh /opt/ahead/go.sh && sleep 1' || { leave /w/stage; exit 1; }
leave /w/stage
cd /w/stage && find . -xdev -type f -anewer /w/mark | sort > /w/hot
touch /w/mark; sleep 2
${plain()}
enter /w/stage 'cd /opt/project && unshare -n pio run -e ${board} -v >/dev/null 2>&1' || { leave /w/stage; exit 1; }
leave /w/stage
cd /w/stage && find . -xdev -type f -anewer /w/mark | sort > /w/both
grep -vxFf /w/hot /w/both > /w/warm || true
mount -o remount,relatime /w
wc -l /w/hot /w/warm
rm -f opt/ahead/*.sh`);
    writeFileSync(`${work}recipe.json`, JSON.stringify(recipe));
  }
  await sh("pack", `${IN}
leave /w/stage
rm -f /w/stage/etc/resolv.conf; rm -rf /w/stage/tmp/* /w/stage/root/.cache
mkdir -p /w/stage/proc /w/stage/dev /w/stage/sys
# Not EROFS: this kernel has no vmap, which compressed EROFS needs.
awk '{ sub(/^\\.\\//, ""); gsub(/ /, "\\\\ "); print $0, 30000 }' /w/hot > /w/order
awk '{ sub(/^\\.\\//, ""); gsub(/ /, "\\\\ "); print $0, 20000 }' /w/warm >> /w/order
mksquashfs /w/stage /dev/wdc -sort /w/order -noappend -no-progress -quiet -all-root -comp zstd -Xcompression-level 15 -b 128K
sync`);
} finally {
  await vm.exec("sh", ["-c", "sync; umount /w"], { user: "root" }).catch(() => {});
  await vm.sync().catch(() => {});
  await vm.stop?.();
}

// The superblock has the size.
const fd = openSync(`${work}out.img`, "r+");
const sb = Buffer.alloc(96);
readSync(fd, sb, 0, 96, 0);
if (sb.toString("latin1", 0, 4) !== "hsqs") throw new Error("no image was made");
const size = Math.ceil(Number(sb.readBigUInt64LE(40)) / 4096) * 4096;
ftruncateSync(fd, size);
closeSync(fd);

// Whether the page's kernel can read every file of it.
const fresh = await createKernel({ worker: true, cpus: 4, memoryMiB: 1024, disks: [{ kind: "file", path: `${work}out.img`, readOnly: true }] });
const r = await fresh.exec("sh", ["-c", "mkdir -p /x && mount -t squashfs -o ro /dev/wda /x && find /x -type f -exec cat {} + | wc -c"], { user: "root" });
if (r.exitCode) throw new Error(`cannot be read: ${r.stderr}`);
console.log(`${(Number(r.stdout) / 2 ** 20).toFixed(0)} MiB of files`);
await fresh.stop?.();

renameSync(`${work}out.img`, `${out}${board}.squashfs`);
const recipe = JSON.parse(readFileSync(`${work}recipe.json`, "utf8"));
writeFileSync(`${out}${board}.json`, `${JSON.stringify({ size, built: Date.now(), platformio: PLATFORMIO, platform: B.ini.match(/platform = (\S+)/)[1], libraries: [...new Set(WARM.join("\n").match(/\w+(?=\.h)/g))], recipe })}\n`);
console.log(`${out}${board}.squashfs: ${(size / 2 ** 20).toFixed(0)} MiB`);
execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", `${root}scripts/pio-recipe.mjs`, board], { stdio: "inherit" });
process.exit(0);

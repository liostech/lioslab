# LiosLab 3D Scene API (`lioslab/3d`)

Every 3D simulation in LiosLab is defined by a single declarative **`scene.tsx`** file mounted right inside the code editor's file navigator. It hot-reloads in real time, binds directly to your 2D circuit's emulated hardware, and runs a 3D rigid-body + spring + conveyor physics engine with zero Three.js boilerplate.

**Coordinate system:** Units are in **centimeters (cm)**, **Y-up** (`y = 0` is the arena floor), and **`+X` is forward** (`rot` angles are in **degrees**).

---

## 1. World & Environment Components

### `<Arena>`
Root container for the 3D scene.

| Prop | Type | Default | Description |
|---|---|---|---|
| `floor` | `"grid" \| "mat" \| "wood" \| "sumo"` | `"grid"` | Floor visual style (white mat for line follower, black/white ring for Sumo, blueprint grid, or workbench wood). |
| `size` | `[width, depth]` | `[180, 140]` | Arena floor dimensions in cm (`40..600`). |
| `walls` | `boolean` | `true` | Whether to generate perimeter collision walls. |
| `wallHeight` | `number` | `14` | Height of perimeter walls in cm. |
| `gravity` | `number` | `-980` | Vertical gravity acceleration in cm/s². |
| `camera` | `"orbit" \| "chase" \| "top" \| "fpv"` | `"orbit"` | Initial viewport camera mode. |

### `<Track>`
Draws a line-follower track tape onto the arena floor and exposes it to `<IRSensor>` reflectance checks.

| Prop | Type | Default | Description |
|---|---|---|---|
| `preset` | `"none" \| "circuit" \| "oval" \| "figure8" \| "slalom" \| "custom"` | `"oval"` | Built-in track shape or `"custom"` polyline. |
| `lineWidth` | `number` | `3.8` | Tape width in cm (`1.5..12`). |
| `points` | `[x, z][]` | `[]` | Control points in cm when `preset="custom"`. |
| `closed` | `boolean` | `true` | `true` = closed loop; `false` = open start-to-finish track with start/end markers. |
| `smooth` | `boolean` | `true` | `true` = Catmull-Rom spline; `false` = sharp straight segments (ideal for 90° corners). |

### `<Conveyor>`
Motorized conveyor belt with directional traction and animated slats.

| Prop | Type | Default | Description |
|---|---|---|---|
| `id` | `string` | auto | Body identifier. |
| `pos` | `[x, y, z]` | `[0, 4, 0]` | Belt center in cm. |
| `size` | `[w, h, d]` | `[100, 8, 22]` | Belt housing dimensions in cm. |
| `speed` | `number` | `26` | Surface speed in cm/s at nominal motor speed (`10 tps`). |
| `dir` | `[dx, dz]` | `[1, 0]` | Belt transport direction vector in XZ. |
| `bind` | `string` | — | Optional DC motor part ID from the 2D circuit (e.g. `"motor1"`). |

### `<Group>` & `<Light>`
- `<Group pos={[x,y,z]} rot={[rx,ry,rz]} scale={1}>...</Group>` — Transform hierarchy container.
- `<Light kind="point"|"directional"|"ambient" pos={[x,y,z]} color="#fff" intensity={1} />`

---

## 2. Geometry, Custom 3D Shapes & External Models

| Component | Key Props |
|---|---|
| `<Box>` | `id`, `pos={[x,y,z]}`, `rot={[rx,ry,rz]}`, `size={[w,h,d]}`, `color`, `roughness`, `metalness`, `emissive`, `opacity`, `physics`, `mass`, `friction`, `restitution`, `pickup` |
| `<RoundedBox>` | `id`, `pos`, `rot`, `size={[w,h,d]}`, `radius` (corner bevel), `smoothness`, `color`, `metalness`, `roughness`, `physics` — ideal for enclosures (MP3 players, phones, IoT boxes) |
| `<Cylinder>` | `id`, `pos`, `rot`, `radius`, `radiusTop`, `radiusBottom`, `height`, `segments`, `color`, `physics` |
| `<Cone>` | `id`, `pos`, `rot`, `radius`, `height`, `segments`, `openEnded`, `color`, `physics` |
| `<Sphere>` | `id`, `pos`, `radius`, `segments`, `color`, `physics` |
| `<Capsule>` | `id`, `pos`, `rot`, `radius`, `length`, `color`, `physics` |
| `<Torus>` | `id`, `pos`, `rot`, `radius`, `tube`, `arc` (deg), `color`, `physics` |
| `<Plane>` | `pos`, `rot`, `size={[w,d]}`, `color` |
| `<Extrude>` | `id`, `pos`, `rot`, `points={[[x,y], ...]}`, `depth`, `bevel`, `center` (default `true`), `color`, `physics` — extrudes any 2D polygon profile into 3D (brackets, plates, gears) |
| `<Mesh>` | `id`, `pos`, `rot`, `vertices={[x,y,z,...]}` or `[[x,y,z], ...]`, `indices={[i0,i1,i2,...]}`, `normals`, `uvs`, `flatShading`, `doubleSide`, `center`, `color`, `physics` — custom triangle mesh |
| `<Model>` | `id`, `src` (`.glb`, `.gltf`, `.stl`, `.obj` from project 3D Assets, `data:` URI, or HTTPS URL), `format`, `pos`, `rot`, `scale`, `fit` (auto-scale max dimension to cm), `center` (default `true`), `ground` (sit flush on `y=0`), `color`, `roughness`, `metalness`, `opacity`, `physics`, `size` |

All primitives and `<Group id="...">` / `<Model id="...">` can be animated at runtime in `useFrame` via `setPos(id, x, y, z)`, `setRot(id, rx, ry, rz)`, `setScale(id, sx, sy, sz)`, and `setColor(id, color, emissiveIntensity)`.

**Importing CAD / Blender models:** Open the 3D drawer → **TSX** tab → click **Import 3D (.glb/.stl/.obj)** to embed a model inside `scene.assets` and insert `<Model src="your-file.glb" fit={16} ground />`.

**`physics` modes:**
- `"static"` — immovable collider (walls, posts, pedestals).
- `"dynamic"` — affected by gravity, conveyor traction, rover pushes, and kinematic sweeps.
- `"kinematic"` — driven by a parent joint (`<SG90>` / `<MotorJoint>`), pushes dynamic bodies using real 2D OBB SAT collision normals.
- `"zone"` — translucent floor marker / goal zone (no solid collision).
- `"none"` — decorative mesh only.

---

## 3. Hardware, Actuators & Sensors (Auto-Bound to 2D Circuit)

| Component | Description |
|---|---|
| `<Rover>` | Differential-drive or Mecanum chassis (`id`, `pos={[x,z]}`, `yaw`, `left`, `right`, `frontLeft`, `frontRight`, `rearLeft`, `rearRight`, `drive="diff"\|"mecanum"`, `length`, `width`, `wheelRadius`, `wheelBase`, `speedScale`). |
| `<SG90>` | Micro servo joint (`bind`, `pos`, `rot`, `axis="x"\|"y"\|"z"`, `min`, `max`, `invert`, `spring={{ stiffness, damping }}`). Children rotate with the horn! |
| `<MotorJoint>` | Continuous rotation motor joint (`bind`, `pos`, `axis`, `invert`). |
| `<Gripper>` | Servo-driven claw (`id`, `bind`, `pos`, `radius`, `invert`) that grabs and drops `pickup={true}` bodies. |
| `<TTWheel>` | Yellow TT gearmotor + rubber wheel (`bind`, `pos`, `side="left"\|"right"`, `radius`, `color`). |
| `<HCSR04>` | Ultrasonic distance sensor (`bind`, `pos`, `rot`, `beam`). Performs height-aware 3D raycasts and feeds real echo timing back into `pulseIn()`. |
| `<VL53L0X>` | Time-of-Flight laser rangefinder (`bind`, `pos`, `rot`, `beam`). |
| `<IRSensor>` | FC-51 IR reflectance sensor (`bind`, `pos`, `rot`). Samples `<Track>` tape or Sumo ring edge beneath the sensor. |
| `<OLED>` | Live SSD1306 / ST7735 / ILI9341 display projection (`bind`, `pos`, `rot`, `size={[w,h]}`). |
| `<LCD>` | Live backlit character LCD / 7-segment display (`bind`, `pos`, `rot`, `size={[w,h]}`, `cols`, `rows`, `bg`, `fg`). |
| `<LED>` / `<RGBLed>` | Live emissive LEDs (`bind`, `pos`, `color`). |
| `<ArduinoUno>`, `<L298N>`, `<BatteryPack>`, `<Standoff>`, `<JumperWire>` | Detailed procedural 3D hardware boards and wiring. |

---

## 4. Virtual 3D Camera & ESP32-CAM Streaming (`<Camera>`)

You can mount one or more live virtual 3D cameras anywhere in your scene — on a `<Rover>` nose, on a pan/tilt `<SG90>` turret, or fixed overhead.

```tsx
<Camera
  id="esp_cam"
  bind="cam-ov2640"   // Streams live JPEG frames straight to ESP32-CAM / OV2640!
  pos={[9.6, 8.8, 0]} // Local position (cm)
  rot={[0, 0, -28]}   // Tilt -28° downward toward the floor (+X is forward)
  fov={70}            // Vertical field of view (degrees)
  width={160}         // Capture width (32..320 px)
  height={120}        // Capture height (24..240 px)
  fps={10}            // Capture rate (1..20 fps)
  preview             // Auto-show bottom-right PiP preview if no <CameraPreview> is mounted
/>
```

### How ESP32-CAM / OV2640 Vision Simulation Works
1. **Real firmware path (`bind="cam-ov2640"` / `"sense-cam"` / `"ov2640"`):**
   - Every captured 3D frame is encoded to JPEG and delivered directly into the emulated OV2640 hardware (`part.setCameraFrame(jpeg)`).
   - Your actual **ESP32-CAM / XIAO ESP32-S3 Sense** C++ or MicroPython sketch calling `esp_camera_fb_get()` receives the real live 3D scene from the robot's POV!
   - For lightweight MicroPython vision (e.g. color sorting), the OV2640 SCCB I2C (`0x30`, bank `0`) also exposes the live center-ROI average RGB & frame sequence counter at registers **`0xD0` (R), `0xD1` (G), `0xD2` (B), `0xD3` (seq)**.
2. **Direct pixel inspection in `scene.tsx` (`getCameraFrame`):**
   - Inside `useFrame`, call `getCameraFrame("esp_cam")` to read the rendered RGBA buffer directly:
     - `frame.width`, `frame.height`, `frame.pixels` (`Uint8Array` RGBA top-to-bottom)
     - `frame.rgbAt(nx, ny)` → `[r, g, b]` (`nx, ny ∈ [0, 1]`)
     - `frame.lumaAt(nx, ny)` → grayscale luminance `0..1`
     - `frame.lineCentroid(rowNorm = 0.72, darkThreshold = 0.35)` → `{ offset: -1..+1, coverage: 0..1 } | null`

---

## 5. Custom Floating UI Panels & Drawing API (`<Panel>`, `<DrawTool>`)

Any `scene.tsx` can build its own interactive viewport HUD, parameter sliders, camera monitor, or **interactive 3D floor drawing tool** using `useState` + `<Panel>`:

```tsx
import {
  Arena, Track, Panel, Stat, Select, Slider, Toggle, DrawTool, Button, CameraPreview,
  useState, useFrame
} from "lioslab/3d";

export default function CustomTrackLab() {
  const [preset, setPreset] = useState("circuit");
  const [points, setPoints] = useState([]);
  const [lineWidth, setLineWidth] = useState(4.2);
  const [drawing, setDrawing] = useState(false);

  return (
    <Arena floor="mat" size={[260, 190]} walls={false}>
      <Track preset={preset} lineWidth={lineWidth} points={points} />

      <Panel id="lab" title="Track Studio" pos="top-right">
        <Stat label="Points" value={String(points.length)} accent />
        <Select label="Preset" value={preset} options={["circuit", "oval", "figure8", "slalom", "custom"]} onChange={setPreset} />
        <Slider label="Tape" value={lineWidth} min={2} max={8} step={0.2} unit="cm" onChange={setLineWidth} />
        <DrawTool
          label="Draw Track"
          active={drawing}
          color="#10b981"
          simplify={2.5}
          closed={true}
          hint="Drag on the 3D floor to draw"
          onToggle={setDrawing}
          onStroke={(pts) => {
            setPoints(pts);
            setPreset("custom");
            setDrawing(false);
          }}
        />
        <Button label="Clear Custom" onClick={() => { setPoints([]); setPreset("circuit"); }} />
      </Panel>
    </Arena>
  );
}
```

### `<Panel>` Controls Reference

| Component | Props | Purpose |
|---|---|---|
| `<Panel>` | `id`, `title`, `pos="top-right"\|"top-left"\|"bottom-right"\|"bottom-left"` | Translucent floating overlay card on the 3D viewport. |
| `<Stat>` | `label`, `value`, `accent?` | Live monospace readout (updated in-place without DOM flicker). |
| `<Button>` | `label`, `variant="default"\|"primary"\|"danger"`, `onClick` | Action button. |
| `<Select>` | `label`, `value`, `options`, `onChange(value)` | Dropdown selector (`string[]` or `{ value, label }[]`). |
| `<Slider>` | `label`, `value`, `min`, `max`, `step`, `unit?`, `onChange(num)` | Live numeric slider. |
| `<Toggle>` | `label`, `value`, `onChange(bool)` | Boolean ON/OFF switch. |
| `<DrawTool>` | `label`, `active`, `color`, `simplify`, `closed`, `hint`, `onToggle(bool)`, `onStroke(points)` | Activates freehand 3D floor drawing with live preview line & RDP polyline simplification (`[x, z][]` in cm). |
| `<CameraPreview>` | `camera`, `label?`, `width?`, `height?` | Streams live rendered frames from `<Camera id={camera} />` inside `<Panel>`. |

---

## 6. Hooks Reference

### `useState(initialValue)`
Reactive scene state persisted across renders and frames. Calling `setState` re-evaluates `<Panel>` controls and `<Track>` geometry smoothly without resetting physics or restarting the MCU.

### `useHardware()`
Universal live bridge to **every sensor, actuator, display, audio amp, LED strip, and radio** on the 2D bench:
- `hw.servo(partId?)` → `{ deg, rad, norm }`
- `hw.motor(partId?)` → speed in turns/sec (`tps`)
- `hw.stepper(partId?)` → `{ angle, steps }` (`stepper`, `a4988`)
- `hw.audio(partId?)` → `{ active, rms, hz, rate }` (`max98357a` I2S amp, `speaker`, `buzzer`, `piezo`, `mic`)
- `hw.led(partId?)` → `0..1`
- `hw.rgb(partId?)` → `[r, g, b]` in `0..1`
- `hw.pixel(partId?, index?)` → `#rrggbb` hex for NeoPixel / WS2812 strips & rings (`led0..ledN` or `color`)
- `hw.signal(partId, key, fallback?)` → any numeric `part.state(key)`
- `hw.text(partId, key, fallback?)` → any string or numeric `part.state(key)` (LCD `line1`/`line2`/`text`, 7-seg `text`, SD `files`, LoRa/CAN/nRF24 `tx`/`rx`, NeoPixel `led0`)
- `hw.state(partId)` → full `Record<string, string | number>` snapshot of any bench part
- `hw.setSensor(partId, key, value)` → inject any `part.control(key)` input back into the 2D circuit!

### `useFrame((ctx) => { ... })`
Runs every simulation frame while running:
- `ctx.dt`, `ctx.time`, `ctx.hw`, `ctx.arena`
- `ctx.getRover(id?)` → `{ id, x, z, yaw, v, omega, startX, startZ } | null`
- `ctx.getCameraFrame(id?)` → `TsxCameraFrame | null` (`pixels`, `rgbAt`, `lumaAt`, `lineCentroid`)
- `ctx.getBody(id)`, `ctx.listBodies()`
- `ctx.setPos(id, x, y, z)`, `ctx.setVel(id, vx, vy, vz)`, `ctx.applyImpulse(id, dvx, dvy, dvz)`, `ctx.setRot(id, rx, ry, rz)`
- `ctx.setColor(id, color, emissiveIntensity?)` — dynamically update diffuse/emissive color on any `<Box>`, `<Cylinder>`, or `<Sphere>` (works on both physics bodies and `physics="none"` visual parts!)
- `ctx.setScale(id, sx, sy, sz)` — dynamically scale any named mesh (e.g. bouncing speaker cone or audio VU bars)
- `ctx.spawn(spec)`, `ctx.remove(id)`
- `ctx.raycast(x, z, yawRad, maxCm?, halfConeRad?)`
- `ctx.every(intervalSec, key?)` — rate-limited timer helper
- `ctx.log(message)`

---

## 7. Universal Sensor & Actuator Keys Reference

### Sensor Inputs (`hw.setSensor(partId, key, value)`)

| Category | Part Types | Control Keys |
|---|---|---|
| Distance & Proximity | `hc-sr04`, `vl53l0x`, `obstacle`, `touch`, `button`, `switch` | `cm`, `mm`, `near` (`0\|1`), `touch` (`0\|1`), `on` (`0\|1`) |
| Color & Light | `tcs34725`, `bh1750`, `ldr` | `red`, `green`, `blue` (`0..255`), `lux` |
| Motion / IMU / Nav | `mpu6050`, `hmc5883l`, `gps`, `hx711` | `ax`, `ay`, `az`, `gx`, `gy`, `gz`, `heading` (`0..360`), `lat`, `lon`, `kmh`, `course`, `alt`, `fix`, `g` (grams) |
| Environment & Bio | `bme280`, `dht22`, `aht20`, `sht31`, `mlx90614`, `ds18b20`, `ntc`, `max30102`, `rc522` | `temp`, `hum`, `hpa`, `ambient`, `object`, `bpm`, `spo2`, `card` (`0\|1`), `level` (`0..100`) |
| Analog Controls | `pot`, `joystick`, `supply` | `pos` (`0..100`), `x` (`-100..100`), `y` (`-100..100`), `volts` |

### Actuator & Peripheral Outputs (`hw.signal` / `hw.text` / helpers)

| Category | Part Types | Read API & Keys |
|---|---|---|
| Audio / MP3 / Sound | `max98357a` (I2S Amp), `speaker`, `buzzer`, `piezo`, `mic` | `hw.audio(id)` → `{ active, rms, hz, rate }`, `hw.signal(id, "ma")` |
| Displays | `ssd1306`, `st7735`, `ili9341`, `lcd1602`, `tm1637`, `7seg` | `<OLED bind={id} />`, `<LCD bind={id} />`, `hw.text(id, "text")`, `hw.text(id, "line1")`, `hw.signal(id, "backlight")` |
| LEDs & Strips | `led`, `rgb-led`, `neopixel`, `ws2812-strip`, `ws2812-ring` | `hw.led(id)`, `hw.rgb(id)`, `hw.pixel(id, i)`, `hw.text(id, "led0")`, `hw.signal(id, "lit")` |
| Motion & Power | `servo`, `motor`, `stepper`, `a4988`, `pca9685`, `relay` | `hw.servo(id)`, `hw.motor(id)`, `hw.stepper(id)`, `hw.signal(id, "ch0")`, `hw.signal(id, "on")` |
| Storage & Radios | `sdcard`, `lora`, `nrf24`, `can` | `hw.text(id, "files")`, `hw.text(id, "file:track.txt")`, `hw.text(id, "tx")`, `hw.text(id, "rx")` |

### Example: 3D MP3 Player / I2S Boombox Visualizer
```tsx
import { Arena, Box, Cylinder, LCD, Panel, Stat, Button, Slider, useState, useHardware, useFrame } from "lioslab/3d";

export default function Mp3Boombox3D() {
  const hw = useHardware();
  const [vol, setVol] = useState(70);
  const [rmsText, setRmsText] = useState("0%");

  useFrame(({ every, setScale, setColor }) => {
    const a = hw.audio("amp1"); // MAX98357A I2S Amp or Buzzer
    const pulse = 1 + (a.rms / 100) * 0.22;
    setScale("woofer-l", pulse, 1, pulse);
    setScale("woofer-r", pulse, 1, pulse);
    for (let i = 0; i < 6; i++) {
      const lit = a.rms > (i + 1) * 14;
      setColor("vu-" + i, lit ? (i > 4 ? "#ef4444" : "#22c55e") : "#1e293b", lit ? 1.4 : 0);
    }
    if (every(0.15, "hud")) setRmsText(Math.round(a.rms) + "% (" + Math.round(a.hz) + " Hz)");
  });

  return (
    <Arena floor="wood" size={[100, 80]} walls={false}>
      <Box id="body" pos={[0, 10, 0]} size={[48, 20, 18]} color="#181d25" physics="static" />
      <Cylinder id="woofer-l" pos={[-15, 10, 9.2]} rot={[90, 0, 0]} radius={6.5} height={1.2} color="#334155" physics="none" />
      <Cylinder id="woofer-r" pos={[15, 10, 9.2]} rot={[90, 0, 0]} radius={6.5} height={1.2} color="#334155" physics="none" />
      <LCD bind="lcd1" pos={[0, 13, 9.2]} rot={[0, -90, 0]} size={[14, 5]} cols={16} rows={2} />
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <Box key={i} id={"vu-" + i} pos={[-5 + i * 2, 6, 9.2]} size={[1.4, 2.2, 0.5]} color="#1e293b" physics="none" />
      ))}
      <Panel id="mp3-ui" title="3D MP3 Player" pos="top-right">
        <Stat label="Audio Level" value={rmsText} accent />
        <Stat label="Track" value={hw.text("lcd1", "line1", "Idle")} />
        <Slider label="Volume" value={vol} min={0} max={100} step={5} unit="%" onChange={(v) => { setVol(v); hw.setSensor("pot1", "pos", v); }} />
        <Button label="Play / Pause" variant="primary" onClick={() => hw.setSensor("btn_play", "on", 1)} />
      </Panel>
    </Arena>
  );
}
```

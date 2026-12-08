// Procedural Realistic 3D Hardware Parts Library (Three.js, 100% offline, zero external assets).
// Builds authentic electronics modules (Arduino Uno, L298N heatsink driver, HC-SR04 ultrasonic,
// VL53L0X ToF, FC-51 IR sensor, SG90 translucent servo, SSD1306 OLED, TT gearmotors, 18650 pack,
// brass standoffs, treaded rubber wheels, and curved jumper harnesses) so every wired 2D part
// visibly appears and animates on the 3D robot.

import * as THREE from "three";

export interface RealisticWheelHandles {
  group: THREE.Group;
  spinGroup: THREE.Group;
}

export interface RealisticHCSR04Handles {
  group: THREE.Group;
  beam: THREE.Mesh;
  beamMat: THREE.MeshBasicMaterial;
}

export interface RealisticIRHandles {
  group: THREE.Group;
  ledMat: THREE.MeshStandardMaterial;
}

export interface RealisticSG90Handles {
  group: THREE.Group;
  hornPivot: THREE.Group;
}

// Shared physical materials (disposed cleanly only if not reused; using lightweight helper per rig)
function mats() {
  return {
    pcbTeal: new THREE.MeshStandardMaterial({ color: "#007c84", roughness: 0.42, metalness: 0.12 }),
    pcbRed: new THREE.MeshStandardMaterial({ color: "#b91c1c", roughness: 0.42, metalness: 0.12 }),
    pcbBlue: new THREE.MeshStandardMaterial({ color: "#1d4ed8", roughness: 0.44, metalness: 0.12 }),
    pcbNavy: new THREE.MeshStandardMaterial({ color: "#14335f", roughness: 0.42, metalness: 0.15 }),
    pcbPurple: new THREE.MeshStandardMaterial({ color: "#6d28d9", roughness: 0.42, metalness: 0.14 }),
    icBlack: new THREE.MeshStandardMaterial({ color: "#181a1c", roughness: 0.52, metalness: 0.08 }),
    plasticDark: new THREE.MeshStandardMaterial({ color: "#202428", roughness: 0.58, metalness: 0.06 }),
    heatsinkBlack: new THREE.MeshStandardMaterial({ color: "#17191d", roughness: 0.34, metalness: 0.72 }),
    metalSilver: new THREE.MeshStandardMaterial({ color: "#d4dce6", roughness: 0.24, metalness: 0.88 }),
    brass: new THREE.MeshStandardMaterial({ color: "#d4a644", roughness: 0.3, metalness: 0.82 }),
    blueTerminal: new THREE.MeshStandardMaterial({ color: "#2563eb", roughness: 0.46, metalness: 0.08 }),
    yellowMotor: new THREE.MeshStandardMaterial({ color: "#eab308", roughness: 0.42, metalness: 0.06 }),
    tireRubber: new THREE.MeshStandardMaterial({ color: "#17181b", roughness: 0.9, metalness: 0.02 }),
    whitePlastic: new THREE.MeshStandardMaterial({ color: "#f1f5f9", roughness: 0.42, metalness: 0.05 }),
    sg90Blue: new THREE.MeshStandardMaterial({
      color: "#2563eb",
      roughness: 0.25,
      metalness: 0.05,
      transparent: true,
      opacity: 0.84,
    }),
    greenLed: new THREE.MeshStandardMaterial({ color: "#22c55e", emissive: "#22c55e", emissiveIntensity: 1.4 }),
    redLed: new THREE.MeshStandardMaterial({ color: "#ef4444", emissive: "#ef4444", emissiveIntensity: 1.2 }),
  };
}

/**
 * Authentic Arduino Uno R3 board in cm (6.86 cm x 5.33 cm), lying flat in XZ with +X forward, +Y up.
 */
export function makeArduinoUno3D(scale = 1): THREE.Group {
  const m = mats();
  const g = new THREE.Group();
  g.scale.setScalar(scale);

  // Teal PCB
  const pcb = new THREE.Mesh(new THREE.BoxGeometry(6.8, 0.18, 5.3), m.pcbTeal);
  pcb.position.y = 0.09;
  pcb.castShadow = true;
  pcb.receiveShadow = true;
  g.add(pcb);

  // Silver USB-B port (back-left)
  const usb = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.05, 1.2), m.metalSilver);
  usb.position.set(-2.9, 0.68, -1.45);
  usb.castShadow = true;
  g.add(usb);

  // Black DC barrel jack (back-right)
  const jack = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.05, 0.9), m.plasticDark);
  jack.position.set(-2.85, 0.68, 1.75);
  g.add(jack);

  // ATmega328P 28-pin DIP IC + socket
  const ic = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.36, 0.78), m.icBlack);
  ic.position.set(1.05, 0.36, 0.85);
  g.add(ic);

  // 16 MHz metallic crystal
  const xtal = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.28, 0.36), m.metalSilver);
  xtal.position.set(-0.9, 0.32, 0.25);
  g.add(xtal);

  // Digital & Analog black female pin header strips
  const hdrD = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.82, 0.28), m.plasticDark);
  hdrD.position.set(0.65, 0.58, -2.35);
  const hdrA = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.82, 0.28), m.plasticDark);
  hdrA.position.set(0.95, 0.58, 2.35);
  g.add(hdrD, hdrA);

  // Reset button
  const rstBase = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.22, 0.55), m.metalSilver);
  rstBase.position.set(-2.6, 0.28, -2.2);
  const rstCap = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.16, 10), m.whitePlastic);
  rstCap.position.set(-2.6, 0.44, -2.2);
  g.add(rstBase, rstCap);

  // Glowing green ON power LED
  const pwrLed = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.14, 0.16), m.greenLed);
  pwrLed.position.set(2.35, 0.24, -1.1);
  g.add(pwrLed);

  return g;
}

/**
 * Authentic Red L298N Dual H-Bridge Motor Driver (4.3 cm x 4.3 cm) with finned black heatsink & blue terminals.
 */
export function makeL298N3D(scale = 1): THREE.Group {
  const m = mats();
  const g = new THREE.Group();
  g.scale.setScalar(scale);

  // Red PCB
  const pcb = new THREE.Mesh(new THREE.BoxGeometry(4.3, 0.18, 4.3), m.pcbRed);
  pcb.position.y = 0.09;
  pcb.castShadow = true;
  g.add(pcb);

  // Tall black anodized finned aluminum heatsink
  const hsBase = new THREE.Mesh(new THREE.BoxGeometry(1.1, 2.35, 2.55), m.heatsinkBlack);
  hsBase.position.set(-0.55, 1.35, 0);
  hsBase.castShadow = true;
  g.add(hsBase);
  for (let i = -2; i <= 2; i++) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.55, 2.35, 0.16), m.heatsinkBlack);
    fin.position.set(-1.3, 1.35, i * 0.52);
    g.add(fin);
  }

  // L298N Multiwatt IC mounted against heatsink
  const chip = new THREE.Mesh(new THREE.BoxGeometry(0.42, 1.55, 1.9), m.icBlack);
  chip.position.set(0.18, 1.15, 0);
  g.add(chip);

  // 3× Blue screw terminal blocks (OUT1/2, OUT3/4, 12V/GND/5V)
  const termL = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.95, 1.15), m.blueTerminal);
  termL.position.set(0.3, 0.65, -1.65);
  const termR = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.95, 1.15), m.blueTerminal);
  termR.position.set(0.3, 0.65, 1.65);
  const termPwr = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.95, 1.6), m.blueTerminal);
  termPwr.position.set(1.6, 0.65, -0.7);
  g.add(termL, termR, termPwr);

  // Dual electrolytic filter capacitors
  for (const z of [-0.55, 0.55]) {
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.85, 12), m.icBlack);
    cap.position.set(0.95, 0.6, z);
    const top = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.05, 12), m.metalSilver);
    top.position.set(0.95, 1.04, z);
    g.add(cap, top);
  }

  // Glowing red power LED
  const led = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.14, 0.18), m.redLed);
  led.position.set(1.55, 0.24, 1.0);
  g.add(led);

  return g;
}

/**
 * Dual 18650 Li-Ion Battery Holder (7.4V) mounted neatly on the lower chassis deck.
 */
export function makeBatteryPack3D(scale = 1): THREE.Group {
  const m = mats();
  const g = new THREE.Group();
  g.scale.setScalar(scale);

  const tray = new THREE.Mesh(new THREE.BoxGeometry(7.2, 1.25, 3.9), m.plasticDark);
  tray.position.y = 0.625;
  tray.castShadow = true;
  g.add(tray);

  const cellMat = new THREE.MeshStandardMaterial({ color: "#0ea5e9", roughness: 0.35, metalness: 0.25 });
  for (const z of [-0.95, 0.95]) {
    const cell = new THREE.Mesh(new THREE.CylinderGeometry(0.86, 0.86, 6.4, 16), cellMat);
    cell.rotation.z = Math.PI / 2;
    cell.position.set(0, 1.05, z);
    cell.castShadow = true;
    g.add(cell);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.38, 0.12, 10), m.metalSilver);
    cap.rotation.z = Math.PI / 2;
    cap.position.set(3.26, 1.05, z);
    g.add(cap);
  }
  return g;
}

/**
 * Yellow TT Gearmotor + Treaded Rubber Wheel with 5-Spoke Rim (axis along Z, wheel spins around Z).
 */
export function makeTTWheelAssembly3D(
  wheelRadiusCm: number,
  rimColor: string,
  sideSign: -1 | 1,
): RealisticWheelHandles {
  const m = mats();
  const group = new THREE.Group();

  // Yellow TT gearmotor gearbox tucked inboard of wheel
  const motorBody = new THREE.Mesh(new THREE.BoxGeometry(5.6, 2.2, 1.85), m.yellowMotor);
  motorBody.position.set(-1.3, 0, -sideSign * 2.0);
  motorBody.castShadow = true;
  const motorCan = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 2.4, 12), m.metalSilver);
  motorCan.rotation.z = Math.PI / 2;
  motorCan.position.set(-4.6, 0, -sideSign * 2.0);
  const axle = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 2.2, 10), m.whitePlastic);
  axle.rotation.x = Math.PI / 2;
  axle.position.set(0, 0, -sideSign * 0.8);
  group.add(motorBody, motorCan, axle);

  // Spinning wheel assembly
  const spinGroup = new THREE.Group();
  const tireW = 2.4;

  // Rubber tire drum
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(wheelRadiusCm, wheelRadiusCm, tireW, 24), m.tireRubber);
  tire.rotation.x = Math.PI / 2;
  tire.castShadow = true;
  spinGroup.add(tire);

  // Molded rubber tread lugs (12 evenly spaced lugs make rolling unmistakably visible!)
  const lugGeo = new THREE.BoxGeometry(0.45, 0.22, tireW * 0.96);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const lug = new THREE.Mesh(lugGeo, m.tireRubber);
    lug.position.set(Math.cos(a) * wheelRadiusCm, Math.sin(a) * wheelRadiusCm, 0);
    lug.rotation.z = a + Math.PI / 2;
    spinGroup.add(lug);
  }

  // Colored 5-spoke rim (iconic yellow/accent smart-car hub)
  const rimMat = new THREE.MeshStandardMaterial({ color: rimColor, roughness: 0.35, metalness: 0.25 });
  const rimRing = new THREE.Mesh(new THREE.CylinderGeometry(wheelRadiusCm * 0.66, wheelRadiusCm * 0.66, tireW + 0.08, 20), rimMat);
  rimRing.rotation.x = Math.PI / 2;
  spinGroup.add(rimRing);

  const hubCore = new THREE.Mesh(new THREE.CylinderGeometry(wheelRadiusCm * 0.24, wheelRadiusCm * 0.24, tireW + 0.24, 12), m.metalSilver);
  hubCore.rotation.x = Math.PI / 2;
  spinGroup.add(hubCore);

  // 5 spoke recesses / accent ribs for crystal-clear rotation readability
  const spokeGeo = new THREE.BoxGeometry(wheelRadiusCm * 1.18, 0.34, tireW + 0.16);
  for (let i = 0; i < 3; i++) {
    const spoke = new THREE.Mesh(spokeGeo, m.plasticDark);
    spoke.rotation.z = (i * Math.PI) / 3;
    spinGroup.add(spoke);
  }

  group.add(spinGroup);
  return { group, spinGroup };
}

/**
 * Authentic HC-SR04 Ultrasonic Sensor facing +X (4.5 cm wide x 2.0 cm tall in cm).
 */
export function makeHCSR043D(scale = 1, includeBeam = true): RealisticHCSR04Handles {
  const m = mats();
  const group = new THREE.Group();
  const body = new THREE.Group();
  body.scale.setScalar(scale);

  // Blue PCB standing vertically (YZ plane, facing +X)
  const pcb = new THREE.Mesh(new THREE.BoxGeometry(0.18, 2.0, 4.5), m.pcbBlue);
  pcb.castShadow = true;
  body.add(pcb);

  // Twin brushed-aluminum ultrasonic transducer cans (T & R)
  const meshFaceMat = new THREE.MeshStandardMaterial({ color: "#334155", roughness: 0.65, metalness: 0.55 });
  for (const z of [-1.25, 1.25]) {
    const can = new THREE.Mesh(new THREE.CylinderGeometry(0.76, 0.76, 1.15, 18), m.metalSilver);
    can.rotation.z = Math.PI / 2;
    can.position.set(0.65, 0, z);
    can.castShadow = true;
    const grille = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 0.08, 16), meshFaceMat);
    grille.rotation.z = Math.PI / 2;
    grille.position.set(1.22, 0, z);
    body.add(can, grille);
  }

  // Silver 4 MHz oval crystal at top-center
  const xtal = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.36, 0.95), m.metalSilver);
  xtal.position.set(0.22, 0.68, 0);
  body.add(xtal);

  // 4-pin header at bottom
  for (let i = 0; i < 4; i++) {
    const pin = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.65, 0.14), m.metalSilver);
    pin.position.set(0.12, -1.25, -0.38 + i * 0.254);
    body.add(pin);
  }
  group.add(body);

  // Soft volumetric ultrasonic sensing cone (unit length along +X, scaled dynamically)
  const coneGeo = new THREE.ConeGeometry(1, 1, 18, 1, true);
  coneGeo.translate(0, -0.5, 0);
  coneGeo.rotateZ(Math.PI / 2);
  const beamMat = new THREE.MeshBasicMaterial({
    color: "#22d3ee",
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const beam = new THREE.Mesh(coneGeo, beamMat);
  beam.position.set(1.25 * scale, 0, 0);
  beam.visible = includeBeam;
  group.add(beam);

  return { group, beam, beamMat };
}

/**
 * Authentic Purple VL53L0X Laser Time-of-Flight Breakout facing +X.
 */
export function makeVL53L0X3D(scale = 1): RealisticHCSR04Handles {
  const m = mats();
  const group = new THREE.Group();
  const body = new THREE.Group();
  body.scale.setScalar(scale);

  const pcb = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.3, 2.2), m.pcbPurple);
  const sensor = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.45, 0.68), m.icBlack);
  sensor.position.set(0.18, 0, 0);
  const lens = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.22, 0.44), new THREE.MeshStandardMaterial({ color: "#7f1d1d", roughness: 0.15, metalness: 0.6 }));
  lens.position.set(0.32, 0, 0);
  body.add(pcb, sensor, lens);
  group.add(body);

  const beamGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 8);
  beamGeo.translate(0, 0.5, 0);
  beamGeo.rotateZ(-Math.PI / 2);
  const beamMat = new THREE.MeshBasicMaterial({ color: "#f43f5e", transparent: true, opacity: 0.42, depthWrite: false });
  const beam = new THREE.Mesh(beamGeo, beamMat);
  beam.position.set(0.35 * scale, 0, 0);
  group.add(beam);

  return { group, beam, beamMat };
}

/**
 * Authentic FC-51 / TCRT5000 IR Reflectance Module with twin IR emitter/receiver diodes & live trigger LED.
 */
export function makeIRModule3D(scale = 1): RealisticIRHandles {
  const m = mats();
  const group = new THREE.Group();
  group.scale.setScalar(scale);

  const pcb = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.16, 1.4), m.pcbBlue);
  // Blue potentiometer trimpot
  const pot = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.48, 0.65), m.blueTerminal);
  pot.position.set(-0.2, 0.32, 0);
  const screw = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.08, 10), m.metalSilver);
  screw.position.set(-0.2, 0.58, 0);
  // Twin IR LEDs (clear emitter + dark photodiode receiver) pointing forward/down
  const irClear = new THREE.Mesh(
    new THREE.SphereGeometry(0.26, 10, 10),
    new THREE.MeshStandardMaterial({ color: "#cbd5e1", transparent: true, opacity: 0.78, roughness: 0.15 }),
  );
  irClear.position.set(1.35, 0, -0.32);
  const irDark = new THREE.Mesh(new THREE.SphereGeometry(0.26, 10, 10), m.icBlack);
  irDark.position.set(1.35, 0, 0.32);

  // Live detection indicator LED
  const ledMat = new THREE.MeshStandardMaterial({ color: "#22c55e", emissive: "#22c55e", emissiveIntensity: 0.15 });
  const led = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.16, 0.22), ledMat);
  led.position.set(-0.95, 0.16, 0.35);

  group.add(pcb, pot, screw, irClear, irDark, led);
  return { group, ledMat };
}

/**
 * Iconic Translucent-Blue SG90 Micro Servo with mounting ears & rotatable white servo horn.
 */
export function makeSG90Servo3D(scale = 1): RealisticSG90Handles {
  const m = mats();
  const group = new THREE.Group();
  group.scale.setScalar(scale);

  // Main translucent-blue casing (2.25 x 2.25 x 1.2 cm)
  const casing = new THREE.Mesh(new THREE.BoxGeometry(2.25, 2.25, 1.2), m.sg90Blue);
  casing.castShadow = true;
  // Side mounting flanges
  const ears = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.22, 1.2), m.sg90Blue);
  ears.position.y = 0.55;
  // Gearbox boss on top
  const boss = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.58, 0.45, 14), m.sg90Blue);
  boss.position.set(0.5, 1.32, 0);
  const spline = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.34, 12), m.whitePlastic);
  spline.position.set(0.5, 1.62, 0);

  // Rotatable white horn pivot at top of spline
  const hornPivot = new THREE.Group();
  hornPivot.position.set(0.5, 1.72, 0);
  const hornArm = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.14, 0.38), m.whitePlastic);
  hornArm.position.x = 0.65;
  const hornHub = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.18, 12), m.whitePlastic);
  hornPivot.add(hornArm, hornHub);

  group.add(casing, ears, boss, spline, hornPivot);
  return { group, hornPivot };
}

/**
 * Authentic SSD1306 / TFT OLED Breakout PCB with mounting holes, I2C header & live screen plane.
 * Built in right-handed +X-forward coordinates with live framebuffer plane.
 */
export function makeOLED3D(widthM: number, heightM: number, screenMat: THREE.MeshBasicMaterial): THREE.Group {
  const m = mats();
  const g = new THREE.Group();

  // Slightly larger navy-blue breakout PCB behind the OLED glass
  const pcbW = widthM + 0.012;
  const pcbH = heightM + 0.018;
  const pcb = new THREE.Mesh(new THREE.BoxGeometry(0.004, pcbW, pcbH), m.pcbNavy);
  g.add(pcb);

  // 4 corner brass mounting ring pads
  const padGeo = new THREE.CylinderGeometry(0.0028, 0.0028, 0.0048, 10);
  padGeo.rotateZ(Math.PI / 2);
  for (const sy of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pad = new THREE.Mesh(padGeo, m.brass);
      pad.position.set(0, sy * (pcbW * 0.42), sz * (pcbH * 0.42));
      g.add(pad);
    }
  }

  // Dark glass display bezel
  const bezel = new THREE.Mesh(new THREE.BoxGeometry(0.0035, widthM + 0.004, heightM + 0.005), m.icBlack);
  bezel.position.x = 0.0032;
  g.add(bezel);

  // Live pixel texture plane facing +X (exact right-handed ROS basis: +U = +Y_ros, +V = +Z_ros, +N = +X_ros)
  const screenGeo = new THREE.PlaneGeometry(widthM, heightM);
  const basis = new THREE.Matrix4().makeBasis(
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(1, 0, 0),
  );
  const screenMesh = new THREE.Mesh(screenGeo, screenMat);
  screenMesh.quaternion.setFromRotationMatrix(basis);
  screenMesh.position.set(0.0054, 0, 0);
  g.add(screenMesh);

  return g;
}

/**
 * Curved realistic jumper wire tube connecting two 3D points (e.g., Uno header -> L298N / HC-SR04).
 */
export function makeJumperWire3D(from: THREE.Vector3, to: THREE.Vector3, color: string, archCm = 1.6): THREE.Mesh {
  const mid = from.clone().lerp(to, 0.5);
  mid.y += archCm;
  const curve = new THREE.CatmullRomCurve3([from, mid, to]);
  const geo = new THREE.TubeGeometry(curve, 12, 0.13, 6, false);
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05 });
  return new THREE.Mesh(geo, mat);
}

/** Hexagonal brass M3 standoff pillar between chassis decks. */
export function makeBrassStandoff3D(heightCm: number): THREE.Mesh {
  const m = mats();
  return new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, heightCm, 6), m.brass);
}

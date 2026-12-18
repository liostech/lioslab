export { Board, type BoardEvents, type BoardOptions } from "./board.ts";
export { Bench, type BenchUpdate, type Flow } from "./bench.ts";
export { BOARDS, BOARD_LIST, IDLE_HEX, NO_BOARD, chipOf, registerBoard, unregisterBoard, type BoardDef, type BoardPin } from "./boards.ts";
export { CHIPS, CHIP_LIST, hydrateChip, registerChip, serializeChip, unregisterChip, type BuiltInFamily, type BusRole, type ChipDef, type ChipDescriptor } from "./chips.ts";
export { Engine, type EngineFiles, type EngineHost, type EngineStats, type LoadResult, type RegionInfo, type Screen } from "./engine.ts";
export { parseFirmware, type Firmware } from "./firmware.ts";
export {
  ABI_VERSION, EventKind, Fault, Level, Mode, Pull, Region, Stop,
  decodeEvents, decodePins,
  type LioEvent, type PinState, type StopCode,
} from "./layout.ts";
export { bytesCard, blobCard, type Card } from "./card.ts";
export { deployMethod, deployParts, deploySerial, deployUsb, type DeployMethod, type Port, type Usb } from "./deploy/index.ts";
export { Bluetooth, type BtDevice, type BtStatus } from "./bt.ts";
export { uuid, uuidText, Prop, type FoundService, type FoundChar } from "./gatt.ts";
export { DEFAULT_WIFI, Net, NetPort, buildEspNowActionBody, parseEspNowPayload, parseIp4, ipText, type HttpReply, type NetInbound, type NetOutside, type NetStatus, type WifiSettings } from "./net.ts";
export {
  Cluster, VirtualLan, assignLanNodes, detectGpioRoutes, detectSpiRoutes, detectUartRoutes, projectForBoard, rewriteBenchUpdate,
  type ClusterEvents, type ClusterSummary, type ClusterSyncOptions, type GpioEndpoint, type GpioNet,
  type LanNode, type ProjectedBoard, type SpiRoute, type TrafficEvent, type UartRoute,
} from "./cluster.ts";
export { LIBRARY, PALETTE, registerPart, unregisterPart } from "./library/index.ts";
export { BLOCK_OUTPUTS, FAMILIES, GATE_KINDS, type Family } from "./library/logic.ts";
export { PACKAGES, drawPackage, packageSpot } from "./ic.ts";
export {
  boardsOf, checkedBoards, checkedInstances, checkedLinks, checkedWires, codeFreeProblem, expand, MAX_BOARDS, MAX_INSIDE, pinSpot, plainDrawing, plugged, propsOf, seat, socketHoles, validatePart,
  type BoardInstance, type PackageKind, type PackageSpec, type PartApi, type TruthTable, type Feed, type FeedPoint, type PartCircuit, type PartControl, type PartDef, type PartInstance, type PartPin, type PartProp, type Project,
  type PropValue, type VirtualLink, type Wire,
  tagPlace,
} from "./parts.ts";
export { isUf2, parseUf2, type Uf2Block } from "./uf2.ts";
export { PartTrial, type TrialPin } from "./trial.ts";
export { Trial } from "./trial-page.ts";
export { compile } from "./lockdown.ts";
export { partsTour } from "./demos.ts";
export { KEYBOARD, MOUSE, Keys, mouseReports } from "./keys.ts";
export { MAX_POINTS, csvPoints, feedNote, gpxPoints, takesFeed } from "./feed.ts";
export { checkedFeed } from "./parts.ts";
export { CARD_BYTES, cardOf, filesOf, shortName, type CardFile } from "./library/fat.ts";
export { sanitizeVcdName, serializeVcd, vcdBit, vcdId, type VcdChannel, type VcdOptions, type VcdScope, type VcdTimescale } from "./vcd.ts";
export { decodeI2c, decodeSpi, decodeUart, type DecodedFrame, type LogicTrace } from "./protocol-decode.ts";
export { addressForLine, findElfSection, formatWatchValue, lineForAddress, parseDwarfLines, resolveWatchAddress, watchWidth, type SourceLine, type WatchFormat } from "./dwarf.ts";
export { CTRL_A, CTRL_B, CTRL_C, CTRL_D, CTRL_E, MICROPYTHON_RUNTIMES, PYTHON_TEMPLATES, RawPasteUploader, RawReplSession, buildSaveFileScript, bundlePythonModules, encodeRawReplExec, type MicroPythonRuntime, type RawReplResult, type RawReplTransport } from "./micropython.ts";
export { MICROPYTHON_CATALOG, MICROPYTHON_CATALOG_MAP, type PythonLib, type PythonLibFile } from "./micropython-libs.ts";
export {
  computeShareId, decodeShareHash, encodeShareHash, handleShareRequest, injectShareMetaHtml, readShareMeta, summarizeSharePayload, validateSharePayload,
  type ShareBucket, type ShareListResponse, type ShareRecord, type ShareStats, type ShareSummary,
} from "./share.ts";
export {
  commitOrthogonalClick, dragOrthogonalSegment, finishOrthogonalWire, nearestSegment, orthogonalPath, previewOrthogonal, routeOrthogonal, segmentAxis, segmentsOf, simplifyOrthogonal,
  type Pt, type Rect, type RouteOptions, type WireSegment,
} from "./wire-route.ts";
export {
  armEndEffectorPos, initialRoverPose, isPointOnSumoEdge, isPointOnTrack, raycastArena, roverSensorWorld, simplifyTrackPoints, stepMecanumRover, stepRover, trackPolyline,
  type ArmAngles, type RobotArena, type RobotCameraMode, type RobotChassis, type RobotDriveMode, type RobotFloorStyle, type RobotObstacle, type RobotPresetKind, type RobotScene, type RobotTrack, type RobotTrackPreset, type RoverPose,
} from "./robot.ts";
export {
  autoBuildRobotTwin,
  buildAiWorldPrompt,
  DISPLAY_PART_TYPES,
  type AiWorldPromptContext,
  type AutoBuildTwinResult,
} from "./robot-world.ts";
export {
  ChallengeTracker,
  detectChallengeMode,
  type ChallengeMode,
  type ChallengeStatus,
} from "./robot-challenge.ts";
export {
  compileTsxScene,
  createCameraFrame,
  createHardwareApi,
  DEFAULT_TSX_SCENE_CODE,
  defaultRobotScene,
  normalizeRobotScene,
  parseTsxDegVec3,
  parseTsxVec3,
  patchTrackInTsxCode,
  stepSpring,
  transpileTsx,
  TSX_SCENE_TEMPLATES,
  TsxPhysicsWorld,
  type EvaluatedTsxScene,
  type SpringConfig,
  type SpringState,
  type TsxBodyHandle,
  type TsxBodyState,
  type TsxCameraFrame,
  type TsxCameraSpec,
  type TsxCompileResult,
  type TsxConveyorZone,
  type TsxFrameCallback,
  type TsxFrameContext,
  type TsxHardwareApi,
  type TsxHardwareHost,
  type TsxNode,
  type TsxNodeType,
  type TsxPanelControl,
  type TsxPanelPosition,
  type TsxPanelSpec,
  type TsxPhysicsMode,
  type TsxRoverHandle,
  type TsxRoverSim,
  type TsxSceneTemplate,
  type TsxSpawnSpec,
  type TsxStateStore,
  type Vec2,
  type Vec3,
} from "./robot-tsx.ts";

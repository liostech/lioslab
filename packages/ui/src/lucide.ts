// The icons, from Lucide (ISC). Only those named here are in the pages.

import {
  Activity, Archive, ArrowLeft, ArrowLeftRight, ArrowRight, ArrowUpToLine, Award, Ban, Bell, BookOpen, Bot, Cable, ChartColumn, Check, CheckCheck, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleQuestionMark, CircuitBoard, ClipboardCheck, Clock, CodeXml, Copy, Cpu, Download, DoorClosed, DoorOpen, Eye, EyeOff, FileText, FileUp, Flag, FlaskConical, FolderOpen, GraduationCap, GripVertical, Hammer, History, House, KeyRound, Keyboard, Landmark, LayoutGrid, Link, ListChecks, LoaderCircle, Lock, LogIn, LogOut, Mail, Maximize, Menu, MessageSquare, Minus, MonitorPlay, Package, PanelRight, Paperclip, Pause, Pencil, Pin, PinOff, Play, Plug, Plus, ReceiptText, Redo2, RefreshCw, RotateCcw, RotateCw, Rocket, Save, ScrollText, Search, SearchX, Send, Server, Settings, ShieldCheck, ShoppingCart, SkipBack, SlidersHorizontal, Sparkles, Square, StepForward, Tag, Terminal, Ticket, Trash2, Undo2, Unlink, Unplug, Upload, User, UserMinus, UserPlus, Users, Volume2, VolumeX, Wallet, Wrench, X, Zap, ZoomIn, ZoomOut, TextAlignStart, Usb, Repeat, type IconNode,
} from "lucide";

export const ICONS = {
  tag: Tag, wallet: Wallet, receipt: ReceiptText, chat: MessageSquare, spark: Sparkles, flag: Flag, shield: ShieldCheck, clip: Paperclip, home: House, grid: LayoutGrid, chart: ChartColumn, bell: Bell, user: User, users: Users,
  play: Play, pause: Pause, stop: Square, doc: FileText, quiz: ListChecks, cpu: Cpu, search: Search, plus: Plus, minus: Minus, right: ChevronRight, left: ChevronLeft, up: ChevronUp, down: ChevronDown, next: ArrowRight, back: ArrowLeft, x: X, check: Check, checks: CheckCheck,
  lock: Lock, clock: Clock, eye: Eye, hide: EyeOff, trash: Trash2, gear: Settings, server: Server, drag: GripVertical, award: Award, retry: RotateCcw, reload: RefreshCw, down2: Download, mail: Mail, menu: Menu,
  save: Save, copy: Copy, send: Send, edit: Pencil, login: LogIn, logout: LogOut, book: BookOpen, cap: GraduationCap, cart: ShoppingCart, undo: Undo2, redo: Redo2, upload: Upload, file: FileUp, folder: FolderOpen, code: CodeXml, log: ScrollText, archive: Archive, pin: Pin, unpin: PinOff, link: Link, unlink: Unlink, plug: Plug, unplug: Unplug, ban: Ban,
  sound: Volume2, mute: VolumeX, open: DoorOpen, shut: DoorClosed, bank: Landmark, key: KeyRound, ticket: Ticket, swap: ArrowLeftRight, video: MonitorPlay, rocket: Rocket, circuit: CircuitBoard, history: History, tool: Wrench, cable: Cable, flask: FlaskConical, help: CircleQuestionMark, bot: Bot, invite: UserPlus, dismiss: UserMinus, hand: ClipboardCheck, busy: LoaderCircle, first: ArrowUpToLine, clear: SearchX, hammer: Hammer, box: Package,
  zoomIn: ZoomIn, zoomOut: ZoomOut, fit: Maximize, step: StepForward, rewind: SkipBack, turn: RotateCw, align: TextAlignStart, usb: Usb, again: Repeat,
  wave: Activity, keys: Keyboard, panel: PanelRight, sliders: SlidersHorizontal, term: Terminal, bolt: Zap,
} satisfies Record<string, IconNode>;
export type Icon = keyof typeof ICONS;

/** What is inside an icon's svg. */
export const inside = (n: Icon): string =>
  (ICONS[n] as IconNode).map(([tag, at]) => `<${tag} ${Object.entries(at).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("");

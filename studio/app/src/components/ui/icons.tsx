/**
 * Unified Lucide icon registry for KB Labs Studio and plugins.
 *
 * Every icon renders from `lucide-react` at a uniform geometric stroke weight
 * (`strokeWidth={1.75}`, `size="1em"`) and inherits `currentColor`.
 * Both legacy `*Outlined` manifest names and canonical kebab-case aliases
 * are registered in `AVAILABLE_ICONS`.
 */

import * as React from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  AreaChart,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  AudioLines,
  BarChart3,
  Bell,
  BellOff,
  Blocks,
  BookOpen,
  Bot,
  Box,
  Boxes,
  Braces,
  Bug,
  Building2,
  Cable,
  Calendar,
  CalendarClock,
  Camera,
  ChartNoAxesCombined,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  Circle,
  CircleGauge,
  ClipboardList,
  Clock,
  Clock3,
  Cloud,
  CloudDownload,
  CloudUpload,
  Code2,
  Compass,
  Contact,
  Copy,
  Cpu,
  Crosshair,
  Database,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode,
  FileCode2,
  FileDiff,
  FileImage,
  FileJson,
  FileSearch,
  FileSpreadsheet,
  FileText,
  Filter,
  Flag,
  Flame,
  FlaskConical,
  Folder,
  FolderKanban,
  FolderOpen,
  Gift,
  GitBranch,
  GitCommitHorizontal,
  GitCompare,
  GitFork,
  Github,
  Gitlab,
  GitMerge,
  GitPullRequest,
  Globe,
  GripVertical,
  Hammer,
  HardDrive,
  Heart,
  HelpCircle,
  History,
  Home,
  Image,
  Info,
  Keyboard,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  LayoutTemplate,
  Lightbulb,
  LineChart,
  List,
  ListOrdered,
  ListTree,
  Loader2,
  Lock,
  LogOut,
  Mail,
  Maximize2,
  Megaphone,
  Menu,
  MessageSquare,
  MessagesSquare,
  Minimize2,
  Minus,
  Monitor,
  Moon,
  MoreHorizontal,
  MoreVertical,
  Navigation,
  Network,
  Package,
  PackageCheck,
  Palette,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  PanelRightOpen,
  PanelsTopLeft,
  PauseCircle,
  Pencil,
  PieChart,
  Pin,
  PlayCircle,
  Plug,
  Plus,
  Puzzle,
  Radio,
  Redo2,
  RefreshCw,
  Rocket,
  RotateCcw,
  RotateCw,
  Save,
  ScatterChart,
  ScrollText,
  Search,
  Server,
  Settings,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Store,
  Sun,
  Table,
  Tag,
  Terminal,
  Timer,
  Trash2,
  Trophy,
  Undo2,
  Unlock,
  Upload,
  User,
  UserCheck,
  UserPlus,
  Users,
  Video,
  Webhook,
  Wifi,
  Workflow,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';

type IconComponentProps = Omit<LucideProps, 'ref'> & {
  spin?: boolean;
};

const DEFAULT_STROKE_WIDTH = 1.75;

function createUnifiedIcon(Icon: LucideIcon, displayName: string): React.FC<IconComponentProps> {
  const UnifiedIcon: React.FC<IconComponentProps> = ({
    size = '1em',
    strokeWidth = DEFAULT_STROKE_WIDTH,
    spin,
    className,
    style,
    ...rest
  }) => (
    <Icon
      aria-hidden="true"
      size={size}
      strokeWidth={strokeWidth}
      className={[className, spin ? 'animate-spin' : undefined].filter(Boolean).join(' ') || undefined}
      style={style}
      {...rest}
    />
  );
  UnifiedIcon.displayName = displayName;
  return UnifiedIcon;
}

// Legacy *Outlined symbols (re-exported for compatibility, backed by Lucide)
export const HomeOutlined = createUnifiedIcon(Home, 'HomeOutlined');
export const DashboardOutlined = createUnifiedIcon(LayoutDashboard, 'DashboardOutlined');
export const MenuOutlined = createUnifiedIcon(Menu, 'MenuOutlined');
export const AppstoreOutlined = createUnifiedIcon(LayoutGrid, 'AppstoreOutlined');
export const LayoutOutlined = createUnifiedIcon(LayoutTemplate, 'LayoutOutlined');
export const SettingOutlined = createUnifiedIcon(Settings, 'SettingOutlined');
export const UnorderedListOutlined = createUnifiedIcon(List, 'UnorderedListOutlined');
export const OrderedListOutlined = createUnifiedIcon(ListOrdered, 'OrderedListOutlined');

// Actions & Controls
export const PlayCircleOutlined = createUnifiedIcon(PlayCircle, 'PlayCircleOutlined');
export const PauseCircleOutlined = createUnifiedIcon(PauseCircle, 'PauseCircleOutlined');
export const StopOutlined = createUnifiedIcon(Square, 'StopOutlined');
export const ReloadOutlined = createUnifiedIcon(RefreshCw, 'ReloadOutlined');
export const SyncOutlined = createUnifiedIcon(RefreshCw, 'SyncOutlined');
export const SpinOutlined = createUnifiedIcon(RefreshCw, 'SpinOutlined');
export const PlusOutlined = createUnifiedIcon(Plus, 'PlusOutlined');
export const MinusOutlined = createUnifiedIcon(Minus, 'MinusOutlined');
export const CloseOutlined = createUnifiedIcon(X, 'CloseOutlined');
export const CheckOutlined = createUnifiedIcon(Check, 'CheckOutlined');
export const EditOutlined = createUnifiedIcon(Pencil, 'EditOutlined');
export const DeleteOutlined = createUnifiedIcon(Trash2, 'DeleteOutlined');
export const SaveOutlined = createUnifiedIcon(Save, 'SaveOutlined');
export const DownloadOutlined = createUnifiedIcon(Download, 'DownloadOutlined');
export const UploadOutlined = createUnifiedIcon(Upload, 'UploadOutlined');
export const ExportOutlined = createUnifiedIcon(ExternalLink, 'ExportOutlined');
export const ImportOutlined = createUnifiedIcon(Download, 'ImportOutlined');
export const CopyOutlined = createUnifiedIcon(Copy, 'CopyOutlined');
export const SearchOutlined = createUnifiedIcon(Search, 'SearchOutlined');
export const FilterOutlined = createUnifiedIcon(Filter, 'FilterOutlined');
export const ArrowUpOutlined = createUnifiedIcon(ArrowUp, 'ArrowUpOutlined');
export const ArrowDownOutlined = createUnifiedIcon(ArrowDown, 'ArrowDownOutlined');
export const ArrowLeftOutlined = createUnifiedIcon(ArrowLeft, 'ArrowLeftOutlined');
export const ArrowRightOutlined = createUnifiedIcon(ArrowRight, 'ArrowRightOutlined');
export const HolderOutlined = createUnifiedIcon(GripVertical, 'HolderOutlined');

// Status & Alerts
export const CheckCircleOutlined = createUnifiedIcon(CheckCircle2, 'CheckCircleOutlined');
export const CloseCircleOutlined = createUnifiedIcon(XCircle, 'CloseCircleOutlined');
export const ExclamationCircleOutlined = createUnifiedIcon(AlertCircle, 'ExclamationCircleOutlined');
export const InfoCircleOutlined = createUnifiedIcon(Info, 'InfoCircleOutlined');
export const WarningOutlined = createUnifiedIcon(AlertTriangle, 'WarningOutlined');
export const QuestionCircleOutlined = createUnifiedIcon(HelpCircle, 'QuestionCircleOutlined');
export const LoadingOutlined = createUnifiedIcon(Loader2, 'LoadingOutlined');

// Files & Folders
export const FileOutlined = createUnifiedIcon(File, 'FileOutlined');
export const FileTextOutlined = createUnifiedIcon(FileText, 'FileTextOutlined');
export const FileSearchOutlined = createUnifiedIcon(FileSearch, 'FileSearchOutlined');
export const FileImageOutlined = createUnifiedIcon(FileImage, 'FileImageOutlined');
export const FilePdfOutlined = createUnifiedIcon(FileText, 'FilePdfOutlined');
export const FileWordOutlined = createUnifiedIcon(FileText, 'FileWordOutlined');
export const FileExcelOutlined = createUnifiedIcon(FileSpreadsheet, 'FileExcelOutlined');
export const FolderOutlined = createUnifiedIcon(Folder, 'FolderOutlined');
export const FolderOpenOutlined = createUnifiedIcon(FolderOpen, 'FolderOpenOutlined');

// Development & Code
export const CodeOutlined = createUnifiedIcon(Code2, 'CodeOutlined');
export const BugOutlined = createUnifiedIcon(Bug, 'BugOutlined');
export const ApiOutlined = createUnifiedIcon(Plug, 'ApiOutlined');
export const ConsoleSqlOutlined = createUnifiedIcon(Terminal, 'ConsoleSqlOutlined');
export const FunctionOutlined = createUnifiedIcon(Braces, 'FunctionOutlined');
export const DeploymentUnitOutlined = createUnifiedIcon(Boxes, 'DeploymentUnitOutlined');
export const BranchesOutlined = createUnifiedIcon(GitBranch, 'BranchesOutlined');
export const NodeIndexOutlined = createUnifiedIcon(Network, 'NodeIndexOutlined');

// Git & Version Control
export const GithubOutlined = createUnifiedIcon(Github, 'GithubOutlined');
export const GitlabOutlined = createUnifiedIcon(Gitlab, 'GitlabOutlined');
export const PullRequestOutlined = createUnifiedIcon(GitPullRequest, 'PullRequestOutlined');
export const MergeCellsOutlined = createUnifiedIcon(GitMerge, 'MergeCellsOutlined');

// Data & Analytics
export const DatabaseOutlined = createUnifiedIcon(Database, 'DatabaseOutlined');
export const TableOutlined = createUnifiedIcon(Table, 'TableOutlined');
export const BarChartOutlined = createUnifiedIcon(BarChart3, 'BarChartOutlined');
export const LineChartOutlined = createUnifiedIcon(LineChart, 'LineChartOutlined');
export const PieChartOutlined = createUnifiedIcon(PieChart, 'PieChartOutlined');
export const AreaChartOutlined = createUnifiedIcon(AreaChart, 'AreaChartOutlined');
export const DotChartOutlined = createUnifiedIcon(ScatterChart, 'DotChartOutlined');

// Communication
export const MailOutlined = createUnifiedIcon(Mail, 'MailOutlined');
export const MessageOutlined = createUnifiedIcon(MessageSquare, 'MessageOutlined');
export const CommentOutlined = createUnifiedIcon(MessagesSquare, 'CommentOutlined');
export const NotificationOutlined = createUnifiedIcon(Megaphone, 'NotificationOutlined');
export const BellOutlined = createUnifiedIcon(Bell, 'BellOutlined');

// Users & Teams
export const UserOutlined = createUnifiedIcon(User, 'UserOutlined');
export const TeamOutlined = createUnifiedIcon(Users, 'TeamOutlined');
export const UsergroupAddOutlined = createUnifiedIcon(UserPlus, 'UsergroupAddOutlined');
export const ContactsOutlined = createUnifiedIcon(Contact, 'ContactsOutlined');

// Time & Calendar
export const ClockCircleOutlined = createUnifiedIcon(Clock, 'ClockCircleOutlined');
export const CalendarOutlined = createUnifiedIcon(Calendar, 'CalendarOutlined');
export const HistoryOutlined = createUnifiedIcon(History, 'HistoryOutlined');
export const FieldTimeOutlined = createUnifiedIcon(Timer, 'FieldTimeOutlined');

// Media & Visual
export const PictureOutlined = createUnifiedIcon(Image, 'PictureOutlined');
export const CameraOutlined = createUnifiedIcon(Camera, 'CameraOutlined');
export const VideoCameraOutlined = createUnifiedIcon(Video, 'VideoCameraOutlined');
export const EyeOutlined = createUnifiedIcon(Eye, 'EyeOutlined');
export const EyeInvisibleOutlined = createUnifiedIcon(EyeOff, 'EyeInvisibleOutlined');

// Network & Cloud
export const CloudOutlined = createUnifiedIcon(Cloud, 'CloudOutlined');
export const CloudDownloadOutlined = createUnifiedIcon(CloudDownload, 'CloudDownloadOutlined');
export const CloudUploadOutlined = createUnifiedIcon(CloudUpload, 'CloudUploadOutlined');
export const GlobalOutlined = createUnifiedIcon(Globe, 'GlobalOutlined');
export const WifiOutlined = createUnifiedIcon(Wifi, 'WifiOutlined');
export const LinkOutlined = createUnifiedIcon(Plug, 'LinkOutlined');

// Security
export const LockOutlined = createUnifiedIcon(Lock, 'LockOutlined');
export const UnlockOutlined = createUnifiedIcon(Unlock, 'UnlockOutlined');
export const SafetyOutlined = createUnifiedIcon(Shield, 'SafetyOutlined');
export const SafetyCertificateOutlined = createUnifiedIcon(ShieldCheck, 'SafetyCertificateOutlined');
export const KeyOutlined = createUnifiedIcon(KeyRound, 'KeyOutlined');

// Tools & Utilities
export const ToolOutlined = createUnifiedIcon(Wrench, 'ToolOutlined');
export const BuildOutlined = createUnifiedIcon(Hammer, 'BuildOutlined');
export const ExperimentOutlined = createUnifiedIcon(FlaskConical, 'ExperimentOutlined');
export const RocketOutlined = createUnifiedIcon(Rocket, 'RocketOutlined');
export const RobotOutlined = createUnifiedIcon(Bot, 'RobotOutlined');
export const ThunderboltOutlined = createUnifiedIcon(Zap, 'ThunderboltOutlined');
export const FireOutlined = createUnifiedIcon(Flame, 'FireOutlined');
export const BulbOutlined = createUnifiedIcon(Lightbulb, 'BulbOutlined');

// Misc
export const StarOutlined = createUnifiedIcon(Star, 'StarOutlined');
export const HeartOutlined = createUnifiedIcon(Heart, 'HeartOutlined');
export const TrophyOutlined = createUnifiedIcon(Trophy, 'TrophyOutlined');
export const GiftOutlined = createUnifiedIcon(Gift, 'GiftOutlined');
export const AimOutlined = createUnifiedIcon(Crosshair, 'AimOutlined');
export const FlagOutlined = createUnifiedIcon(Flag, 'FlagOutlined');
export const TagOutlined = createUnifiedIcon(Tag, 'TagOutlined');
export const BookOutlined = createUnifiedIcon(BookOpen, 'BookOutlined');
export const MoreOutlined = createUnifiedIcon(MoreVertical, 'MoreOutlined');
export const EllipsisOutlined = createUnifiedIcon(MoreHorizontal, 'EllipsisOutlined');
export const RightOutlined = createUnifiedIcon(ChevronRight, 'RightOutlined');
export const LeftOutlined = createUnifiedIcon(ChevronLeft, 'LeftOutlined');
export const UpOutlined = createUnifiedIcon(ChevronUp, 'UpOutlined');
export const DownOutlined = createUnifiedIcon(ChevronDown, 'DownOutlined');

// Extra Lucide canonical icons
const ActivityIcon = createUnifiedIcon(Activity, 'ActivityIcon');
const AudioLinesIcon = createUnifiedIcon(AudioLines, 'AudioLinesIcon');
const BellOffIcon = createUnifiedIcon(BellOff, 'BellOffIcon');
const BlocksIcon = createUnifiedIcon(Blocks, 'BlocksIcon');
const BoxIcon = createUnifiedIcon(Box, 'BoxIcon');
const Building2Icon = createUnifiedIcon(Building2, 'Building2Icon');
const CableIcon = createUnifiedIcon(Cable, 'CableIcon');
const CalendarClockIcon = createUnifiedIcon(CalendarClock, 'CalendarClockIcon');
const ChartNoAxesCombinedIcon = createUnifiedIcon(ChartNoAxesCombined, 'ChartNoAxesCombinedIcon');
const CheckCheckIcon = createUnifiedIcon(CheckCheck, 'CheckCheckIcon');
const ChevronsUpDownIcon = createUnifiedIcon(ChevronsUpDown, 'ChevronsUpDownIcon');
const CircleIcon = createUnifiedIcon(Circle, 'CircleIcon');
const CircleGaugeIcon = createUnifiedIcon(CircleGauge, 'CircleGaugeIcon');
const ClipboardListIcon = createUnifiedIcon(ClipboardList, 'ClipboardListIcon');
const Clock3Icon = createUnifiedIcon(Clock3, 'Clock3Icon');
const Edit3Icon = createUnifiedIcon(Edit3, 'Edit3Icon');
const FileCode2Icon = createUnifiedIcon(FileCode2, 'FileCode2Icon');
const FileDiffIcon = createUnifiedIcon(FileDiff, 'FileDiffIcon');
const FolderKanbanIcon = createUnifiedIcon(FolderKanban, 'FolderKanbanIcon');
const GitCommitHorizontalIcon = createUnifiedIcon(GitCommitHorizontal, 'GitCommitHorizontalIcon');
const GitCompareIcon = createUnifiedIcon(GitCompare, 'GitCompareIcon');
const GitForkIcon = createUnifiedIcon(GitFork, 'GitForkIcon');
const KeyboardIcon = createUnifiedIcon(Keyboard, 'KeyboardIcon');
const LayersIcon = createUnifiedIcon(Layers, 'LayersIcon');
const ListTreeIcon = createUnifiedIcon(ListTree, 'ListTreeIcon');
const LogOutIcon = createUnifiedIcon(LogOut, 'LogOutIcon');
const Maximize2Icon = createUnifiedIcon(Maximize2, 'Maximize2Icon');
const Minimize2Icon = createUnifiedIcon(Minimize2, 'Minimize2Icon');
const MonitorIcon = createUnifiedIcon(Monitor, 'MonitorIcon');
const MoonIcon = createUnifiedIcon(Moon, 'MoonIcon');
const NavigationIcon = createUnifiedIcon(Navigation, 'NavigationIcon');
const PackageIcon = createUnifiedIcon(Package, 'PackageIcon');
const PackageCheckIcon = createUnifiedIcon(PackageCheck, 'PackageCheckIcon');
const PaletteIcon = createUnifiedIcon(Palette, 'PaletteIcon');
const PanelLeftIcon = createUnifiedIcon(PanelLeft, 'PanelLeftIcon');
const PanelLeftCloseIcon = createUnifiedIcon(PanelLeftClose, 'PanelLeftCloseIcon');
const PanelLeftOpenIcon = createUnifiedIcon(PanelLeftOpen, 'PanelLeftOpenIcon');
const PanelRightIcon = createUnifiedIcon(PanelRight, 'PanelRightIcon');
const PanelsTopLeftIcon = createUnifiedIcon(PanelsTopLeft, 'PanelsTopLeftIcon');
const PinIcon = createUnifiedIcon(Pin, 'PinIcon');
const PuzzleIcon = createUnifiedIcon(Puzzle, 'PuzzleIcon');
const Redo2Icon = createUnifiedIcon(Redo2, 'Redo2Icon');
const RotateCcwIcon = createUnifiedIcon(RotateCcw, 'RotateCcwIcon');
const RotateCwIcon = createUnifiedIcon(RotateCw, 'RotateCwIcon');
const ScrollTextIcon = createUnifiedIcon(ScrollText, 'ScrollTextIcon');
const ShieldAlertIcon = createUnifiedIcon(ShieldAlert, 'ShieldAlertIcon');
const SlidersHorizontalIcon = createUnifiedIcon(SlidersHorizontal, 'SlidersHorizontalIcon');
const StoreIcon = createUnifiedIcon(Store, 'StoreIcon');
const SunIcon = createUnifiedIcon(Sun, 'SunIcon');
const PanelRightOpenIcon = createUnifiedIcon(PanelRightOpen, 'PanelRightOpenIcon');
const Undo2Icon = createUnifiedIcon(Undo2, 'Undo2Icon');
const UserCheckIcon = createUnifiedIcon(UserCheck, 'UserCheckIcon');
const WebhookIcon = createUnifiedIcon(Webhook, 'WebhookIcon');
const WorkflowIcon = createUnifiedIcon(Workflow, 'WorkflowIcon');
const FileCodeIcon = createUnifiedIcon(FileCode, 'FileCodeIcon');
const FileJsonIcon = createUnifiedIcon(FileJson, 'FileJsonIcon');
const CpuIcon = createUnifiedIcon(Cpu, 'CpuIcon');
const HardDriveIcon = createUnifiedIcon(HardDrive, 'HardDriveIcon');
const ServerIcon = createUnifiedIcon(Server, 'ServerIcon');
const Settings2Icon = createUnifiedIcon(Settings2, 'Settings2Icon');
const RadioIcon = createUnifiedIcon(Radio, 'RadioIcon');
const CompassIcon = createUnifiedIcon(Compass, 'CompassIcon');
const SparklesIcon = createUnifiedIcon(Sparkles, 'SparklesIcon');

/**
 * Registry of all available icons for Studio and plugin developers.
 * Includes legacy `*Outlined` names and canonical kebab-case Lucide names.
 */
export const AVAILABLE_ICONS: Record<string, React.ComponentType<IconComponentProps>> = {
  // Legacy *Outlined keys
  HomeOutlined,
  DashboardOutlined,
  MenuOutlined,
  AppstoreOutlined,
  LayoutOutlined,
  SettingOutlined,
  UnorderedListOutlined,
  OrderedListOutlined,
  PlayCircleOutlined,
  PauseCircleOutlined,
  StopOutlined,
  ReloadOutlined,
  SyncOutlined,
  SpinOutlined,
  PlusOutlined,
  MinusOutlined,
  CloseOutlined,
  CheckOutlined,
  EditOutlined,
  DeleteOutlined,
  SaveOutlined,
  DownloadOutlined,
  UploadOutlined,
  ExportOutlined,
  ImportOutlined,
  CopyOutlined,
  SearchOutlined,
  FilterOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  ArrowLeftOutlined,
  ArrowRightOutlined,
  HolderOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
  InfoCircleOutlined,
  WarningOutlined,
  QuestionCircleOutlined,
  LoadingOutlined,
  FileOutlined,
  FileTextOutlined,
  FileSearchOutlined,
  FileImageOutlined,
  FilePdfOutlined,
  FileWordOutlined,
  FileExcelOutlined,
  FolderOutlined,
  FolderOpenOutlined,
  CodeOutlined,
  BugOutlined,
  ApiOutlined,
  ConsoleSqlOutlined,
  FunctionOutlined,
  DeploymentUnitOutlined,
  BranchesOutlined,
  NodeIndexOutlined,
  GithubOutlined,
  GitlabOutlined,
  PullRequestOutlined,
  MergeCellsOutlined,
  DatabaseOutlined,
  TableOutlined,
  BarChartOutlined,
  LineChartOutlined,
  PieChartOutlined,
  AreaChartOutlined,
  DotChartOutlined,
  MailOutlined,
  MessageOutlined,
  CommentOutlined,
  NotificationOutlined,
  BellOutlined,
  UserOutlined,
  TeamOutlined,
  UsergroupAddOutlined,
  ContactsOutlined,
  ClockCircleOutlined,
  CalendarOutlined,
  HistoryOutlined,
  FieldTimeOutlined,
  PictureOutlined,
  CameraOutlined,
  VideoCameraOutlined,
  EyeOutlined,
  EyeInvisibleOutlined,
  CloudOutlined,
  CloudDownloadOutlined,
  CloudUploadOutlined,
  GlobalOutlined,
  WifiOutlined,
  LinkOutlined,
  LockOutlined,
  UnlockOutlined,
  SafetyOutlined,
  SafetyCertificateOutlined,
  KeyOutlined,
  ToolOutlined,
  BuildOutlined,
  ExperimentOutlined,
  RocketOutlined,
  RobotOutlined,
  ThunderboltOutlined,
  FireOutlined,
  BulbOutlined,
  StarOutlined,
  HeartOutlined,
  TrophyOutlined,
  GiftOutlined,
  AimOutlined,
  FlagOutlined,
  TagOutlined,
  BookOutlined,
  MoreOutlined,
  EllipsisOutlined,
  RightOutlined,
  LeftOutlined,
  UpOutlined,
  DownOutlined,

  // Canonical kebab-case Lucide aliases
  home: HomeOutlined,
  dashboard: DashboardOutlined,
  menu: MenuOutlined,
  apps: AppstoreOutlined,
  blocks: BlocksIcon,
  store: StoreIcon,
  layout: LayoutOutlined,
  settings: SettingOutlined,
  list: UnorderedListOutlined,
  'list-ordered': OrderedListOutlined,
  play: PlayCircleOutlined,
  pause: PauseCircleOutlined,
  stop: StopOutlined,
  refresh: ReloadOutlined,
  sync: SyncOutlined,
  plus: PlusOutlined,
  minus: MinusOutlined,
  close: CloseOutlined,
  check: CheckOutlined,
  pencil: EditOutlined,
  trash: DeleteOutlined,
  save: SaveOutlined,
  download: DownloadOutlined,
  upload: UploadOutlined,
  export: ExportOutlined,
  'external-link': ExportOutlined,
  copy: CopyOutlined,
  search: SearchOutlined,
  filter: FilterOutlined,
  'arrow-up': ArrowUpOutlined,
  'arrow-down': ArrowDownOutlined,
  'arrow-left': ArrowLeftOutlined,
  'arrow-right': ArrowRightOutlined,
  'grip-vertical': HolderOutlined,
  'check-circle': CheckCircleOutlined,
  'x-circle': CloseCircleOutlined,
  'alert-circle': ExclamationCircleOutlined,
  info: InfoCircleOutlined,
  'alert-triangle': WarningOutlined,
  'help-circle': QuestionCircleOutlined,
  loader: LoadingOutlined,
  file: FileOutlined,
  'file-text': FileTextOutlined,
  'file-search': FileSearchOutlined,
  'file-code': FileCodeIcon,
  'file-json': FileJsonIcon,
  folder: FolderOutlined,
  'folder-open': FolderOpenOutlined,
  code: CodeOutlined,
  bug: BugOutlined,
  plug: ApiOutlined,
  terminal: ConsoleSqlOutlined,
  braces: FunctionOutlined,
  boxes: DeploymentUnitOutlined,
  'git-branch': BranchesOutlined,
  'git-pull-request': PullRequestOutlined,
  'git-merge': MergeCellsOutlined,
  workflow: WorkflowIcon,
  network: NodeIndexOutlined,
  database: DatabaseOutlined,
  table: TableOutlined,
  'bar-chart': BarChartOutlined,
  'line-chart': LineChartOutlined,
  'pie-chart': PieChartOutlined,
  activity: ActivityIcon,
  'audio-lines': AudioLinesIcon,
  mail: MailOutlined,
  message: MessageOutlined,
  bell: BellOutlined,
  user: UserOutlined,
  users: TeamOutlined,
  clock: ClockCircleOutlined,
  calendar: CalendarOutlined,
  history: HistoryOutlined,
  timer: FieldTimeOutlined,
  eye: EyeOutlined,
  'eye-off': EyeInvisibleOutlined,
  cloud: CloudOutlined,
  globe: GlobalOutlined,
  lock: LockOutlined,
  'log-out': LogOutIcon,
  unlock: UnlockOutlined,
  shield: SafetyOutlined,
  'shield-check': SafetyCertificateOutlined,
  key: KeyOutlined,
  wrench: ToolOutlined,
  hammer: BuildOutlined,
  flask: ExperimentOutlined,
  rocket: RocketOutlined,
  bot: RobotOutlined,
  zap: ThunderboltOutlined,
  flame: FireOutlined,
  lightbulb: BulbOutlined,
  star: StarOutlined,
  heart: HeartOutlined,
  flag: FlagOutlined,
  tag: TagOutlined,
  book: BookOutlined,
  'more-vertical': MoreOutlined,
  'more-horizontal': EllipsisOutlined,
  'chevron-right': RightOutlined,
  'chevron-left': LeftOutlined,
  'chevron-up': UpOutlined,
  'chevron-down': DownOutlined,
  'panel-right-open': PanelRightOpenIcon,
  'panel-left': PanelLeftIcon,
  'panel-left-close': PanelLeftCloseIcon,
  'panel-left-open': PanelLeftOpenIcon,
  'panel-right': PanelRightIcon,
  'panels-top-left': PanelsTopLeftIcon,
  'bell-off': BellOffIcon,
  box: BoxIcon,
  'building-2': Building2Icon,
  cable: CableIcon,
  'calendar-clock': CalendarClockIcon,
  'chart-no-axes-combined': ChartNoAxesCombinedIcon,
  'check-check': CheckCheckIcon,
  'chevrons-up-down': ChevronsUpDownIcon,
  circle: CircleIcon,
  'circle-gauge': CircleGaugeIcon,
  'clipboard-list': ClipboardListIcon,
  'clock-3': Clock3Icon,
  'edit-3': Edit3Icon,
  'file-code-2': FileCode2Icon,
  'file-diff': FileDiffIcon,
  'folder-kanban': FolderKanbanIcon,
  'git-commit-horizontal': GitCommitHorizontalIcon,
  'git-compare': GitCompareIcon,
  'git-fork': GitForkIcon,
  keyboard: KeyboardIcon,
  layers: LayersIcon,
  'list-tree': ListTreeIcon,
  'maximize-2': Maximize2Icon,
  'minimize-2': Minimize2Icon,
  monitor: MonitorIcon,
  moon: MoonIcon,
  navigation: NavigationIcon,
  package: PackageIcon,
  'package-check': PackageCheckIcon,
  palette: PaletteIcon,
  pin: PinIcon,
  puzzle: PuzzleIcon,
  'redo-2': Redo2Icon,
  'rotate-ccw': RotateCcwIcon,
  'rotate-cw': RotateCwIcon,
  'scroll-text': ScrollTextIcon,
  'shield-alert': ShieldAlertIcon,
  'sliders-horizontal': SlidersHorizontalIcon,
  sun: SunIcon,
  'undo-2': Undo2Icon,
  'user-check': UserCheckIcon,
  webhook: WebhookIcon,
  cpu: CpuIcon,
  'hard-drive': HardDriveIcon,
  server: ServerIcon,
  'settings-2': Settings2Icon,
  radio: RadioIcon,
  compass: CompassIcon,
  sparkles: SparklesIcon,
};

/**
 * Get icon component by name from the unified Lucide registry.
 */
export function getIconComponent(iconName?: string): React.ComponentType<IconComponentProps> | null {
  if (!iconName) {
    return null;
  }

  const icon = AVAILABLE_ICONS[iconName];
  if (!icon) {
    console.warn(`Icon "${iconName}" is not available. Check AVAILABLE_ICONS registry.`);
    return null;
  }

  return icon;
}

/**
 * Render icon by name from the unified Lucide registry.
 */
export function renderIcon(iconName?: string, props?: IconComponentProps): React.ReactElement | null {
  const IconComponent = getIconComponent(iconName);
  if (!IconComponent) {
    return null;
  }
  return <IconComponent {...props} />;
}

/**
 * Get list of all available icon names.
 */
export function getAvailableIconNames(): string[] {
  return Object.keys(AVAILABLE_ICONS).sort();
}

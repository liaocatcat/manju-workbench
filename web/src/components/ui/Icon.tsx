import type { CSSProperties, SVGProps } from 'react'

export type IconName =
  | 'home'
  | 'film'
  | 'layers'
  | 'image'
  | 'video'
  | 'clapper'
  | 'settings'
  | 'plus'
  | 'chevronDown'
  | 'chevronRight'
  | 'chevronLeft'
  | 'lock'
  | 'unlock'
  | 'alert'
  | 'check'
  | 'x'
  | 'refresh'
  | 'arrowRight'
  | 'arrowLeft'
  | 'sparkles'
  | 'info'
  | 'folder'
  | 'clock'
  | 'zap'
  | 'save'
  | 'copy'
  | 'external'
  | 'search'
  | 'eye'
  | 'play'
  | 'pause'
  | 'list'
  | 'loader'
  | 'trash'
  | 'download'
  | 'upload'
  | 'wand'
  | 'shield'
  | 'cpu'
  | 'server'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'more'
  | 'grid'
  | 'sliders'
  | 'book'
  | 'flag'
  | 'circle'
  | 'checkCircle'
  | 'xCircle'
  | 'alertTriangle'
  | 'undo'
  | 'fileText'
  | 'link'
  | 'maximize'
  | 'key'
  | 'terminal'
  | 'undo2'
  | 'rotate'
  | 'user'
  | 'users'
  | 'music'
  | 'scissors'
  | 'wifi'
  | 'wifiOff'
  | 'arrowUpRight'
  | 'history'
  | 'pin'
  | 'star'
  | 'gitBranch'

const PATHS: Record<IconName, JSX.Element> = {
  home: <><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V20h5v-6h4v6h5V9.5" /></>,
  film: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" /></>,
  layers: <><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 13 9 5 9-5" /><path d="m3 17 9 5 9-5" opacity=".45" /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.6" /><path d="m4 17 5-5 3.5 3.5L16 12l4 4.5" /></>,
  video: <><rect x="3" y="5" width="13" height="14" rx="2.5" /><path d="m16 10 5-3v10l-5-3" /></>,
  clapper: <><path d="M3 8.5 20 4l.8 3.6L3.8 12 3 8.5Z" /><rect x="3" y="11.5" width="18" height="8.5" rx="2" /><path d="m8 7.5 2 3M13 6.2l2 3M17.5 5.1l2 3" /></>,
  settings: <><circle cx="12" cy="12" r="3.2" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.3a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.7 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08A1.7 1.7 0 0 0 10.17 3V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.03Z" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  chevronLeft: <path d="m15 6-6 6 6 6" />,
  lock: <><rect x="4.5" y="10.5" width="15" height="10" rx="2.2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></>,
  unlock: <><rect x="4.5" y="10.5" width="15" height="10" rx="2.2" /><path d="M8 10.5V7.5a4 4 0 0 1 7.5-1.8" /></>,
  alert: <><path d="M12 8v5M12 16.5v.2" /><circle cx="12" cy="12" r="9" /></>,
  check: <path d="m4.5 12.5 5 5 10-11" />,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  refresh: <><path d="M20 11a8 8 0 0 0-14.5-4.5L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.5 4.5L20 16" /><path d="M20 20v-4h-4" /></>,
  arrowRight: <><path d="M4 12h16" /><path d="m14 6 6 6-6 6" /></>,
  arrowLeft: <><path d="M20 12H4" /><path d="m10 6-6 6 6 6" /></>,
  sparkles: <><path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" /><path d="m19 15 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 7.8v.2" /></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7.5V12l3.2 2" /></>,
  zap: <path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z" />,
  save: <><path d="M5 3.5h11L19.5 7v13.5h-15V3.5Z" /><path d="M8 3.5v5h7v-5M8 20.5v-6h8v6" /></>,
  copy: <><rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5" /></>,
  external: <><path d="M14 4h6v6" /><path d="M20 4 11 13" /><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="3" /></>,
  play: <path d="M7.5 4.8v14.4L19.5 12 7.5 4.8Z" />,
  pause: <><path d="M8 5v14M16 5v14" /></>,
  list: <><path d="M8.5 6.5h12M8.5 12h12M8.5 17.5h12" /><circle cx="4" cy="6.5" r="1" /><circle cx="4" cy="12" r="1" /><circle cx="4" cy="17.5" r="1" /></>,
  loader: <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />,
  trash: <><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.8 13h9.4l.8-13" /><path d="M10 11v5M14 11v5" /></>,
  download: <><path d="M12 3.5v11" /><path d="m7.5 10.5 4.5 4.5 4.5-4.5" /><path d="M4 20h16" /></>,
  upload: <><path d="M12 15.5v-11" /><path d="m7.5 8.5 4.5-4.5 4.5 4.5" /><path d="M4 20h16" /></>,
  wand: <><path d="m4 20 11-11" /><path d="m14 5 1.2 2.8L18 9l-2.8 1.2L14 13l-1.2-2.8L10 9l2.8-1.2L14 5Z" /><path d="m19 14 .8 1.7 1.7.8-1.7.8L19 19l-.8-1.7-1.7-.8 1.7-.8L19 14Z" /></>,
  shield: <><path d="M12 3 4.5 6v6c0 4.5 3 7.5 7.5 9 4.5-1.5 7.5-4.5 7.5-9V6L12 3Z" /><path d="m8.8 12 2.2 2.2 4.2-4.4" /></>,
  cpu: <><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" rx="1" /><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5" /></>,
  server: <><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.2M7 16.5h.2M11 7.5h5M11 16.5h5" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.2 5.2l1.6 1.6M17.2 17.2l1.6 1.6M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6" /></>,
  moon: <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />,
  monitor: <><rect x="3" y="4" width="18" height="12.5" rx="2" /><path d="M8.5 20.5h7M12 16.5v4" /></>,
  more: <><circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" /></>,
  grid: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" /></>,
  sliders: <><path d="M4 7h10M18 7h2M4 17h2M10 17h10" /><circle cx="16" cy="7" r="2.2" /><circle cx="8" cy="17" r="2.2" /><path d="M4 12h5M13 12h7" /><circle cx="11" cy="12" r="2.2" /></>,
  book: <><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5H6.5A2.5 2.5 0 0 0 4 21V5.5Z" /><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20" /></>,
  flag: <><path d="M5 21V4" /><path d="M5 5h11l-1.5 3.5L16 12H5" /></>,
  circle: <circle cx="12" cy="12" r="7.5" />,
  checkCircle: <><circle cx="12" cy="12" r="9" /><path d="m8 12.3 2.6 2.6 5.2-5.6" /></>,
  xCircle: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></>,
  alertTriangle: <><path d="M12 3.5 21.5 20h-19L12 3.5Z" /><path d="M12 9.5v4.5M12 17v.2" /></>,
  undo: <><path d="M4 8h9a5 5 0 0 1 0 10H8" /><path d="m7.5 4.5-3.5 3.5 3.5 3.5" /></>,
  fileText: <><path d="M6 3h8l4.5 4.5V21H6V3Z" /><path d="M14 3v4.5h4.5M9 12h6M9 16h6" /></>,
  link: <><path d="M10 13.5a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2" /><path d="M14 10.5a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2" /></>,
  maximize: <><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" /></>,
  key: <><circle cx="8" cy="15" r="4" /><path d="m11 12 9-9M16 7l3 3M13 10l2 2" /></>,
  terminal: <><path d="m5 7 5 5-5 5M12 17h7" /></>,
  undo2: <><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></>,
  rotate: <><path d="M4 5v5h5" /><path d="M4.5 10a8 8 0 1 1 2 8.5" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" /></>,
  users: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.8a3.5 3.5 0 0 1 0 6.4M17.5 14.5a6.5 6.5 0 0 1 4 5.5" /></>,
  music: <><path d="M9 18V5l10-2v13" /><circle cx="6.5" cy="18" r="2.5" /><circle cx="16.5" cy="16" r="2.5" /></>,
  scissors: <><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><path d="M8 7.5 20 18M8 16.5 20 6" /></>,
  wifi: <><path d="M3.5 9a13 13 0 0 1 17 0M6.5 12.5a8.5 8.5 0 0 1 11 0M9.5 16a4 4 0 0 1 5 0" /><circle cx="12" cy="19.2" r=".8" /></>,
  wifiOff: <><path d="m3 3 18 18M8.5 8.6a13 13 0 0 1 12 2.4M6.5 12.5a8.5 8.5 0 0 1 6-2.4M9.5 16a4 4 0 0 1 5 0" /><circle cx="12" cy="19.2" r=".8" /></>,
  arrowUpRight: <><path d="M7 17 17 7" /><path d="M8 7h9v9" /></>,
  history: <><path d="M4 5v5h5" /><path d="M4.5 10a8 8 0 1 1 2 8.5" /><path d="M12 8v4.5l3 1.8" /></>,
  pin: <><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5Z" /><path d="M12 14v6" /></>,
  star: <path d="m12 3.5 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 17.4l-5.4 2.9 1.1-6.1-4.5-4.3 6.1-.8L12 3.5Z" />,
  gitBranch: <><circle cx="6" cy="5" r="2.2" /><circle cx="6" cy="19" r="2.2" /><circle cx="18" cy="8" r="2.2" /><path d="M6 7.2v9.6M18 10.2c0 3-2.2 4.3-5.2 4.8-2.4.4-4.2 1-6.8 2" /></>,
}

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName
  size?: number
  strokeWidth?: number
  style?: CSSProperties
}

export function Icon({ name, size = 16, strokeWidth = 1.8, style, ...rest }: IconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={style}
      {...rest}
    >
      {PATHS[name] ?? PATHS.circle}
    </svg>
  )
}

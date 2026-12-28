export function Coast({ night }: { night: boolean }) {
  return (
    <svg
      viewBox="0 0 760 280"
      className={'coast ' + (night ? 'night' : '')}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor={night ? '#233659' : '#76b4b1'} />
          <stop offset="1" stopColor={night ? '#dca595' : '#fff2ca'} />
        </linearGradient>
        <linearGradient id="sea" x2="0" y2="1">
          <stop stopColor="#92c8bd" />
          <stop offset="1" stopColor="#275e67" />
        </linearGradient>
        <linearGradient id="shade">
          <stop stopColor="#0d333c" stopOpacity=".93" />
          <stop offset=".72" stopColor="#173041" stopOpacity="0" />
        </linearGradient>
        <filter id="paper">
          <feTurbulence baseFrequency=".64" numOctaves="3" stitchTiles="stitch" />
        </filter>
        <path
          id="pine"
          d="M0 0l-2-29 -13 3 10-17 -8 3 9-16 -6 2 9-20 1-9 4 17 6 13 -5-2 8 15 -7-2 10 16 -14-2 1 28Z"
        />
      </defs>
      <path fill="url(#sky)" d="M0 0h760v190H0z" />
      <circle cx="548" cy="93" r="52" fill={night ? '#fff5cf' : '#ffdf9a'} />
      <g fill="#fff3d4" opacity=".53">
        <path d="M370 72q49-6 69-3t88 2l-31 2zM557 105q55-7 104-4l-16 3zM404 41l74-3 32 2z" />
      </g>
      <path fill="#94b7ac" d="M0 70L240 60 345 112 419 98 510 140 557 131 596 144 685 80 760 60V180H0Z" />
      <path
        fill="#67999a"
        d="M280 122Q347 100 377 119T474 145L514 158 597 145 641 128 692 110 760 97V182H280Z"
      />
      <path fill="#427679" d="M0 59L254 98 313 139 385 131 422 147 485 161 544 168 609 144 760 116V187H0Z" />
      <path fill="url(#sea)" d="M0 167h760v113H0z" />
      {Array.from({ length: 65 }, (_, i) => (
        <path
          key={i}
          d={`M${300 + ((i * 173) % 460)} ${170 + ((i * 43) % 106)}h${9 + ((i * 19) % 58)}`}
          stroke="#e0e8c9"
          opacity=".43"
        />
      ))}
      {Array.from({ length: 23 }, (_, i) => (
        <path
          key={i}
          d={`M${516 + ((i * 13) % 38)} ${168 + i * 3}h${((i * 7) % 53) + 7}`}
          stroke="#ffe0a2"
          strokeWidth="2"
          opacity=".75"
        />
      ))}
      <g fill="#214d54">
        <path d="M185 144 Q430 126 760 146V193H704C696 144 617 143 606 192H586C585 136 470 135 464 197H447C440 136 329 138 323 201H185Z" />
        <path d="M185 136Q432 118 760 138v3Q432 121 185 139Z" />
        {Array.from({ length: 36 }, (_, i) => (
          <path
            key={i}
            d={`M${220 + i * 16} ${135 - 8 * Math.sin((i / 34) * Math.PI)}v12`}
            stroke="#214d54"
            strokeWidth="2"
          />
        ))}
        <path d="M760 157L717 163 694 184 646 197 621 208H760Z" />
      </g>
      <g fill="#173f46">
        {Array.from({ length: 17 }, (_, i) => (
          <use
            href="#pine"
            key={i}
            transform={`translate(${654 + i * 7} ${198 - i * 2}) scale(${0.35 + i * 0.035 + (i % 4) * 0.19})`}
          />
        ))}
      </g>
      <g fill="#113740">
        <path d="M0 143Q205 139 310 196L382 210 439 249 534 280H0ZM760 224L661 241 626 260 555 280H760Z" />
        {Array.from({ length: 26 }, (_, i) => (
          <use
            href="#pine"
            key={i}
            transform={`translate(${28 + i * 14} ${158 + i * 3}) scale(${2.6 - i * 0.092 + (i % 3) * 0.19})`}
          />
        ))}
        <path d="M477 216q32 5 64-2l-10 9h-41zM509 217v-26l2 1v25z" />
        <path fill="#ffe5b6" d="M507 191l-20 22 20-2z" />
      </g>
      <path
        d="M436 64q6-2 10 4 1-7 8-8M469 79q5 0 8 4 2-6 7-6M402 83q6-1 8 4 2-5 8-6"
        fill="none"
        stroke="#264953"
        strokeWidth="2"
      />
      <path fill="url(#shade)" d="M0 0h760v280H0z" />
      <path filter="url(#paper)" opacity=".14" d="M0 0h760v280H0z" />
    </svg>
  );
}
const paths = {
  play: 'M7 4L20 12 7 20Z',
  pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
  next: 'M5 5l11 7-11 7zM19 5v14',
  back: 'M19 5L8 12l11 7zM5 5v14',
  again: 'M3 10a9 9 0 119 11 9 9 0 01-8-5M3 4v6h6',
  tune: 'M3 6h7m4 0h7M3 12h2m4 0h12M3 18h11m4 0h3M10 4v4M9 10v4M14 16v4',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  wave: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
  down: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  close: 'M6 6l12 12M6 18L18 6',
  plus: 'M4 12h16M12 4v16',
  check: 'M4 12l5 5L20 6',
  loop: 'M3 11V8a2 2 0 012-2h15l-3-3m3 3-3 3M21 13v3a2 2 0 01-2 2H4l3 3m-3-3 3-3',
  clock: 'M12 7v5l3 2M21 12a9 9 0 11-18 0 9 9 0 1118 0',
};
export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={['play', 'pause'].includes(name) ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

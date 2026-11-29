/** The houston mark, a tracking dish, inlined so it needs no request; `size` in px. The mount and feed arm
    follow currentColor (ink on panels, light on the rail); the dish and signal are the --logo-* tokens in
    theme.css. The same art is public/logo.svg and public/favicon.svg. */
export function LogoMark({ size = 20, className = '' }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 512 512" width={size} height={size} className={`flex-none ${className}`} aria-hidden="true">
      <g transform="translate(-20 -10)">
        <path fill="var(--logo-dish)" d="M78 190C42 286 92 394 188 430C254 454 326 436 374 392L118 136C100 152 86 170 78 190Z" />
        <path fill="var(--logo-dish-shine)" fillOpacity={0.35} d="M124 210C106 272 136 338 196 362C236 378 280 371 313 349L144 180C135 189 128 199 124 210Z" />
        <path fill="currentColor" d="M226 296L300 222L316 238L242 312Z" />
        <circle cx="318" cy="216" r="26" fill="var(--logo-signal)" />
        <path fill="currentColor" d="M210 410H306L344 470H172Z" />
        <path fill="none" stroke="var(--logo-signal)" strokeWidth={30} strokeLinecap="round" d="M360 146C386 160 404 182 410 210M378 76C428 98 464 142 474 196" />
      </g>
    </svg>
  )
}

// The glass slides into the right jamb as the visitor starts signing in.
// Coordinates follow cafe.webp, including the frame around the doorway.
export function CafeFront() {
  return (
    <div className="login-street" aria-hidden="true">
      <svg viewBox="0 0 1254 1254" preserveAspectRatio="xMidYMid slice" fill="none">
        <defs>
          <clipPath id="cafe-entrance">
            <rect x="813" y="558" width="185" height="413" />
          </clipPath>
        </defs>
        <g clipPath="url(#cafe-entrance)">
          <g className="login-door">
            <path fill="var(--canvas)" fillOpacity=".38" d="M813 558h185v413H813z" />
            <path fill="var(--accent)" fillOpacity=".12" d="M813 670l112-112h55L813 725zm0 80 185-185v15L813 765z" />
            <path stroke="var(--canvas)" strokeWidth="12" d="M818 558v413m0-6h180" />
            <path stroke="var(--accent)" strokeWidth="3" d="M822 562v396" />
            <path stroke="var(--ink)" strokeWidth="5" d="M833 781h8v48h-8" />
          </g>
        </g>
      </svg>
    </div>
  );
}

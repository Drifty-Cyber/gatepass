export type QrShape = { size: number; path: string };

/** Decorative: the text beside it says what it is. */
export function Qr({ shape }: { shape: QrShape }) {
  return (
    <svg viewBox={`-2 -2 ${shape.size + 4} ${shape.size + 4}`} shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#fff" d={`M-2-2h${shape.size + 4}v${shape.size + 4}h-${shape.size + 4}z`} />
      <path fill="#14163f" d={shape.path} />
    </svg>
  );
}

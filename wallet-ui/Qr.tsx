"use client";
// A QR code drawn as one SVG path in the current text colour, on a white tile so phone cameras read it in dark mode.
import { useMemo } from "react";
import { encode } from "uqr";

export default function Qr({ text, size = 200, label }: { text: string; size?: number; label: string }) {
  const { path, count } = useMemo(() => {
    const { data, size: n } = encode(text, { ecc: "M", border: 0 });
    let d = "";
    data.forEach((row, y) => row.forEach((dark, x) => dark && (d += `M${x} ${y}h1v1h-1z`)));
    return { path: d, count: n };
  }, [text]);
  const quiet = 2;
  return (
    <svg
      className="qr"
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`${-quiet} ${-quiet} ${count + quiet * 2} ${count + quiet * 2}`}
      shapeRendering="crispEdges"
    >
      <rect x={-quiet} y={-quiet} width={count + quiet * 2} height={count + quiet * 2} fill="#fff" />
      <path d={path} fill="#111" />
    </svg>
  );
}

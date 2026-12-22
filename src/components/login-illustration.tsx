const layers = [
  {
    y: 124,
    top: "#526173",
    left: "#6b7b8f",
    right: "#3d4a59",
    outline: "#8995a6",
    ribs: "#8995a6",
  },
  {
    y: 87,
    top: "#edf1f6",
    left: "#cbd3dd",
    right: "#a4afbd",
    outline: "#a4afbd",
    ribs: "#edf1f6",
  },
  {
    y: 50,
    top: "#6ce9ba",
    left: "#4cc79a",
    right: "#35a17a",
    outline: "#35a17a",
    ribs: "#6ce9ba",
  },
]

export function LoginIllustration({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 200 200"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        stroke="#6ce9ba"
        strokeOpacity=".25"
        d="m100 92 96 52.8-96 52.8-96-52.8Z"
      />
      {layers.map((layer) => (
        <g key={layer.y} transform={`translate(0 ${layer.y})`}>
          <path fill={layer.left} d="m20 0 80-44 80 44v16l-80 44-80-44Z" />
          <path fill={layer.right} d="m180 0-80 44v16l80-44Z" />
          <path fill={layer.top} d="m100-44 80 44-80 44-80-44Z" />
          <path stroke={layer.outline} d="m100-33 60 33-60 33-60-33Z" />
          <path
            stroke={layer.ribs}
            strokeWidth="1.5"
            d="M110 42.5v8m10-13.5v8m10-13.5v8m10-13.5v8m10-13.5v8m10-13.5v8m10-13.5v8"
          />
        </g>
      ))}
    </svg>
  )
}

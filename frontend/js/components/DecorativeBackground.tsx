type DecorativeBackgroundProps = {
  showOrbs?: boolean
  showCircuits?: boolean
  showHex?: boolean
}

export default function DecorativeBackground({
  showOrbs = true,
  showCircuits = true,
  showHex = false,
}: DecorativeBackgroundProps) {
  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden>
      {showOrbs && (
        <>
          <div className="orb orb-pink" />
          <div className="orb orb-purple" />
          <div className="orb orb-blue" />
          <div className="orb orb-orange" />
        </>
      )}
      {showHex && <div className="absolute inset-0 hex-pattern opacity-80" />}
      {showCircuits && (
        <>
          <div className="circuit-line left-4 top-1/4 hidden lg:block" />
          <div className="circuit-line right-4 top-1/3 hidden lg:block" style={{ height: 160 }} />
        </>
      )}
    </div>
  )
}

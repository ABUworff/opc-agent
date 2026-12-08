import { useMemo } from 'react'
import { BOBO_RES, drawBobo, type BoboOp } from '../brand/bobo'

type Rect = { x: number; y: number; w: number; fill: string }

/**
 * 波波（Bobo）· 品牌标记。
 * 与安装包图标同源：同一个 drawBobo()、同一个静帧姿态（still）与白底方（plate），
 * 因此界面上看到的和水母图标是同一只——不是两套素材。
 * 像素以 SVG <rect> 输出并合并同行同色像素，开启 crispEdges 保证放大不糊。
 */
export function BoboMark({
  size = 24,
  op = 'idle',
  plate = true,
  className,
  title
}: {
  size?: number
  op?: BoboOp
  plate?: boolean
  className?: string
  title?: string
}) {
  const rects = useMemo(() => {
    const buf = new Uint8Array(BOBO_RES * BOBO_RES * 4)
    drawBobo(buf, op, 0, { still: true, plate, noBlink: true })
    const out: Rect[] = []
    for (let y = 0; y < BOBO_RES; y++) {
      let x = 0
      while (x < BOBO_RES) {
        const i = (y * BOBO_RES + x) * 4
        if (!buf[i + 3]) {
          x += 1
          continue
        }
        const [r, g, b] = [buf[i], buf[i + 1], buf[i + 2]]
        let w = 1
        while (x + w < BOBO_RES) {
          const j = (y * BOBO_RES + x + w) * 4
          if (buf[j + 3] && buf[j] === r && buf[j + 1] === g && buf[j + 2] === b) w += 1
          else break
        }
        out.push({ x, y, w, fill: `rgb(${r},${g},${b})` })
        x += w
      }
    }
    return out
  }, [op, plate])

  return (
    <svg
      viewBox={`0 0 ${BOBO_RES} ${BOBO_RES}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      role={title ? 'img' : 'presentation'}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={className}
    >
      {rects.map((r) => (
        <rect key={`${r.x}-${r.y}`} x={r.x} y={r.y} width={r.w} height={1} fill={r.fill} />
      ))}
    </svg>
  )
}

type NoticeProps = {
  title: string
  detail: string
  hint?: string
  onRetry?: () => void
}

/** 统一的降级提示卡片：端点缺失 / 响应不符 / 未部署服务时使用。 */
export function Notice({ title, detail, hint, onRetry }: NoticeProps) {
  return (
    <div className="notice" role="alert">
      <strong>{title}</strong>
      <p className="notice-detail">{detail}</p>
      {hint ? <p className="notice-hint">{hint}</p> : null}
      {onRetry ? (
        <button type="button" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  )
}

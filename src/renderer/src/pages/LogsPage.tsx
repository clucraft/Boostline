import { useEffect, useState, useRef } from 'react'
import { api } from '../store'

export function LogsPage() {
  const [logs, setLogs] = useState<{ time: string; msg: string }[]>([])
  const [autoScroll, setAutoScroll] = useState(true)
  const scrollRef = useRef<HTMLDivElement>(null)

  const refresh = async () => {
    try {
      const entries = await api.getMobileLogs()
      setLogs(entries)
    } catch {
      // Ignore errors when getting logs
    }
  }

  // Refresh every 2 seconds
  useEffect(() => {
    void refresh()
    const id = setInterval(() => void refresh(), 2000)
    return () => clearInterval(id)
  }, [])

  // Auto-scroll to bottom
  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [logs, autoScroll])

  const copyLogs = () => {
    const text = logs.map((l) => `[${l.time}] ${l.msg}`).join('\n')
    void api.copyText(text)
  }

  return (
    <div className="page">
      <div className="page-header">
        <h2>Diagnostic Logs</h2>
        <div className="btn-group">
          <button className="btn" onClick={copyLogs}>
            Copy to Clipboard
          </button>
          <button className="btn" onClick={refresh}>
            Refresh
          </button>
          <button className={`btn ${autoScroll ? 'primary' : ''}`} onClick={() => setAutoScroll(!autoScroll)}>
            Auto-scroll {autoScroll ? 'ON' : 'OFF'}
          </button>
        </div>
      </div>

      <div className="log-viewer" ref={scrollRef}>
        {logs.length === 0 ? (
          <div className="log-empty">No logs yet. Logs will appear here as the app runs.</div>
        ) : (
          logs.map((log, i) => (
            <div
              key={i}
              className={`log-entry ${log.msg.startsWith('ERROR:') ? 'log-error' : log.msg.startsWith('WARN:') ? 'log-warn' : ''}`}
            >
              <span className="log-time">{log.time}</span>
              <span className="log-msg">{log.msg}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

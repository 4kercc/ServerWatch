import http from './http'

export async function downloadAgentPackage(nodeId, fallbackName = 'serverwatch-agent.zip') {
  const res = await http.get(`/api/agent/install-package/${encodeURIComponent(nodeId)}`, { responseType: 'blob' })
  const blob = res instanceof Blob ? res : new Blob([res], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fallbackName
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

export async function downloadCaBundle() {
  const res = await http.get('/api/ca-public-bundle', { responseType: 'blob' })
  const blob = res instanceof Blob ? res : new Blob([res], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'serverwatch-ca-installer-bundle.zip'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

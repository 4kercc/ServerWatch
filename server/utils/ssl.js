// 内网安全模式：禁用公网 Let's Encrypt/acme.sh 外联和明文验证流程，证书统一使用私有 CA
const pki = require('./pki')

async function issueCert(domainOrIps) {
  throw new Error('已禁用公网 ACME 证书签发。内网环境请使用私有 CA：./serverwatch-linux setup-tls <访问IP>')
}

module.exports = {
  verifyDomain: async () => false,
  issueCert,
  issueLocalIpCert: (ips) => pki.issueServerCert({ ips })
}

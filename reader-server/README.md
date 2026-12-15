# 英文点读工具服务器版
Cloudflare Worker + D1，免费额度内零月租（Workers免费版每天10万请求，D1免费额度足够小规模销售；商业使用允许，以Cloudflare条款为准）。
部署：wrangler d1 create english-reader-db，把 database_id 填入 wrangler.toml；
wrangler secret put ADMIN_PASSWORD_HASH（管理员密码的SHA-256）
wrangler secret put TOKEN_SECRET（随机长字符串）
wrangler secret put CODE_ENCRYPTION_KEY（32字节随机数的base64，单独保管，丢了库存码无法解密）
wrangler deploy
客户页 /reader.html，管理后台 /admin。
旧离线激活码机制已废弃：前端不再含生成/验证密钥，旧码全部失效，正式码只在后台生成、数据库只存哈希。

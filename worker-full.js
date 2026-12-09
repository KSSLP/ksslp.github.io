// ============================================================
// 班级留言板后端 —— 完整 Worker 代码（图片走 ImgBB）
// 整份替换 index.js 的全部内容，然后 wrangler deploy
// ============================================================
// 需要的环境变量 / 机密：
//   DB            D1 数据库绑定
//   BREVO_API_KEY 发验证码 / 登录提醒用
//   IMGBB_KEY     新增！ImgBB 的 API Key（在 imgbb.com 后台 Get API key）
//   可选 MAX_UPLOAD_MB  单张图片上限，默认 5
//
// 注意：旧图床已彻底移除，只需要 IMGBB_KEY 一个图床机密。
//       那个旧机密可以在后台删掉，留着也无害。
//
// 路由一览：
//   POST /api/send-code     发验证码
//   POST /api/register      注册
//   POST /api/login         登录
//   POST /api/check-token   校验 token
//   POST /api/set-nick      改昵称
//   POST /api/upload        上传图片 → 转发 ImgBB → 返回【本 Worker 的代理地址】
//   GET  /api/image-proxy   图片代理，浏览器从这里加载图片（不直接碰 i.ibb.co）
// ============================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// 简单的哈希函数
async function hashPassword(password) {
  const msgUint8 = new TextEncoder().encode(password);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// UA -> "Windows 11 · Edge"
function parseUA(ua) {
  if (!ua) return '未知设备';
  let os = '未知系统';
  if (/Windows NT 10/i.test(ua)) os = 'Windows 10/11';
  else if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let br = '未知浏览器';
  if (/Edg\//i.test(ua)) br = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) br = 'Opera';
  else if (/Firefox\//i.test(ua)) br = 'Firefox';
  else if (/Chrome\//i.test(ua)) br = 'Chrome';
  else if (/Safari\//i.test(ua)) br = 'Safari';
  return os + ' · ' + br;
}

function fmtTime(ts) {
  return new Date(ts).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

async function sendLoginNotice(env, email, info) {
  const row = (k, v) =>
    `<tr><td style="padding:8px 10px;background:#f4f6fb;color:#6b7280;width:84px">${k}</td>` +
    `<td style="padding:8px 10px">${v}</td></tr>`;
  const html = `
  <div style="font-family:-apple-system,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1f2430">
    <h2 style="margin:0 0 16px;font-size:18px;color:#4a5ee8">新设备登录提醒</h2>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.7">你的账号 <strong>${email}</strong> 刚刚在一台新设备上登录了。</p>
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin:16px 0">
      ${row('时间', fmtTime(info.time) + '（北京时间）')}
      ${row('IP 地址', info.ip || '未知')}
      ${row('IP 属地', info.location || '未知')}
      ${row('设备', info.device || '未知')}
      ${row('运营商', info.asn || '未知')}
    </table>
    <p style="margin:16px 0 0;font-size:12px;line-height:1.7;color:#9aa3b2">
      如果这不是你本人的操作，建议尽快修改密码。
    </p>
  </div>`;

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sender: { name: '班级留言板', email: 'noreply@auth.btzx2027class3.dpdns.org' },
      to: [{ email }],
      subject: '新设备登录提醒',
      htmlContent: html,
    }),
  });
  if (!res.ok) console.error('登录提示发信失败:', await res.text());
}

// ============================================================
// 图片上传（ImgBB）
// ============================================================

// 允许上传的图片类型
const ALLOWED_IMAGE_TYPES = {
  'image/jpeg': 1,
  'image/png': 1,
  'image/gif': 1,
  'image/webp': 1,
};

// 读文件头判断真实类型，防止把 .exe 改名成 .jpg 混进来
function sniffImageType(bytes) {
  if (bytes.length < 12) return '';
  const b = bytes;
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  // GIF: "GIF87a" / "GIF89a"
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  // WebP: "RIFF" .... "WEBP"
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

// POST /api/upload
// 请求：multipart/form-data，字段 file=图片文件，token=登录 token
// 返回：{ ok:true, url:"https://<你的Worker域名>/api/image-proxy?url=https%3A%2F%2Fi.ibb.co%2F..." , src:"原始 ImgBB 地址" }
async function handleUpload(request, env) {
  if (!env.IMGBB_KEY) {
    throw new Error('Worker 还没有配置 IMGBB_KEY：请运行 npx wrangler secret put IMGBB_KEY');
  }

  const maxMB = Number(env.MAX_UPLOAD_MB || 5);
  const form = await request.formData();
  const file = form.get('file');
  const token = String(form.get('token') || '').trim();

  if (!file || typeof file === 'string') throw new Error('没有收到图片文件');

  // 必须登录才能传图，防止有人拿你的 Key 当免费图床用
  if (!token) throw new Error('请先登录再上传图片');
  const session = await env.DB.prepare('SELECT email, expires_at FROM sessions WHERE token = ?').bind(token).first();
  if (!session || session.expires_at < Date.now()) throw new Error('登录已过期，请重新登录');

  // 1) 声明类型必须是图片
  const declared = String(file.type || '').toLowerCase();
  if (!ALLOWED_IMAGE_TYPES[declared]) {
    throw new Error('只能上传 JPG / PNG / GIF / WebP 图片');
  }

  // 2) 大小限制
  if (file.size > maxMB * 1024 * 1024) {
    throw new Error(`图片太大了，单张最多 ${maxMB} MB`);
  }
  if (file.size < 16) throw new Error('文件太小，不像是一张图片');

  // 3) 读文件头核实地是图片（防止改后缀）
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const realType = sniffImageType(head);
  if (!realType) throw new Error('这个文件不是有效的图片');
  if (realType !== declared) {
    throw new Error('文件内容和扩展名不一致，请用真正的图片文件');
  }

  // 4) 转给 ImgBB（Key 只在服务端使用，永远不会出现在网页里）
  //    注意：ImgBB 的文件字段名是 image，不是 file
  const fd = new FormData();
  fd.append('image', file, file.name || 'image');

  let upstream;
  try {
    upstream = await fetch('https://api.imgbb.com/1/upload?key=' + encodeURIComponent(env.IMGBB_KEY), {
      method: 'POST',
      body: fd,
    });
  } catch (e) {
    console.error('连接 ImgBB 失败', e);
    throw new Error('连不上图床，请稍后重试');
  }

  const text = await upstream.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* 下面统一处理 */ }

  // 5) 非 200：把 ImgBB 的 error.message 原样透出来，方便排查
  if (!upstream.ok || !data) {
    const msg = (data && data.error && data.error.message) || ('状态 ' + upstream.status);
    console.error('ImgBB 上传失败', upstream.status, text.slice(0, 300));
    if (/invalid api v1 key/i.test(msg)) throw new Error('图床 API Key 无效，请检查 Worker 的 IMGBB_KEY');
    throw new Error('图床上传失败：' + msg);
  }

  // ImgBB 成功时 status_code 也是 200，另外再兜一层
  if (data.status_code && data.status_code !== 200) {
    const msg = (data.error && data.error.message) || ('状态 ' + data.status_code);
    throw new Error('图床上传失败：' + msg);
  }

  // 6) 取直链：优先 url（i.ibb.co 直链），退回 display_url
  const inner = data.data || {};
  const source = inner.url || inner.display_url || '';
  if (!source) throw new Error('图床没有返回图片地址');

  // 7) 不把 ImgBB 直链交给前端 —— i.ibb.co 在国内被墙，前端拿到也加载不出来。
  //    统一换成走本 Worker 的代理地址，浏览器只跟你的域名打交道。
  return {
    ok: true,
    url: proxyUrlFor(request, source),
    // 原始 ImgBB 地址单独返回（前端不渲染它，只是方便你排查）
    src: source,
    full: inner.image && inner.image.url ? inner.image.url : source,
    id: inner.id || '',
  };
}

// ============================================================
// 图片代理（绕过 i.ibb.co 在国内加载不出来的问题）
// ============================================================

// 只允许代理 i.ibb.co 下的图片，防止有人把它当成任意网站的代理
function isAllowedImageUrl(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'https:' && p.hostname.toLowerCase() === 'i.ibb.co';
  } catch (e) {
    return false;
  }
}

// 用发起请求的 Worker 域名拼出代理地址（不写死域名，换了域名也不用手改）
function proxyUrlFor(request, source) {
  const origin = new URL(request.url).origin;
  return origin + '/api/image-proxy?url=' + encodeURIComponent(source);
}

// GET /api/image-proxy?url=https://i.ibb.co/xxxx.png
async function handleImageProxy(request) {
  const target = new URL(request.url).searchParams.get('url') || '';
  if (!target) throw new Error('缺少 url 参数');
  if (!isAllowedImageUrl(target)) throw new Error('只允许代理 i.ibb.co 的图片');

  let upstream;
  try {
    upstream = await fetch(target, {
      method: 'GET',
      // i.ibb.co 会挑请求头，带上浏览器那股劲儿最稳
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://imgbb.com/',
        'Accept': 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'identity',
      },
      redirect: 'follow',
    });
  } catch (e) {
    console.error('代理请求图床失败', e);
    throw new Error('连不上图床，请稍后重试');
  }

  if (!upstream.ok) {
    return new Response('图床返回 ' + upstream.status + '，图片可能已经被删除', {
      status: upstream.status === 404 ? 404 : 502,
      headers: { ...corsHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  // 上游没给 Content-Type 时按扩展名猜一个，保证浏览器当成图片渲染
  let type = (upstream.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!type || type.indexOf('image/') !== 0 && type !== 'application/octet-stream') {
    const ext = (target.split('?')[0].split('.').pop() || '').toLowerCase();
    type = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
      : ext === 'gif' ? 'image/gif'
      : ext === 'webp' ? 'image/webp'
      : ext === 'svg' ? 'image/svg+xml'
      : 'image/png';
  }

  const headers = {
    ...corsHeaders,
    'Content-Type': type,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  };
  const len = upstream.headers.get('Content-Length');
  if (len) headers['Content-Length'] = len;

  // 边下边传，不在 Worker 里把整张图读进内存
  return new Response(upstream.body, { status: 200, headers });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });

    try {
      // 1. 发送验证码
      if (url.pathname === '/api/send-code' && request.method === 'POST') {
        const { email } = await request.json();
        if (!email) throw new Error('邮箱不能为空');

        const lowerEmail = email.toLowerCase();
        if (/@(outlook|hotmail|live)\.com$/.test(lowerEmail)) {
          return json({ error: '请勿使用 Outlook 邮箱，建议使用 QQ 或 163 邮箱' }, 400);
        }

        const user = await env.DB.prepare('SELECT email FROM users WHERE email = ?').bind(lowerEmail).first();
        if (user) throw new Error('该邮箱已注册，请直接登录');

        const code = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = Date.now() + 10 * 60 * 1000;

        await env.DB.prepare('INSERT OR REPLACE INTO otp_codes (email, code, expires_at) VALUES (?, ?, ?)')
          .bind(lowerEmail, code, expiresAt).run();

        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sender: { name: '班级留言板', email: 'noreply@auth.btzx2027class3.dpdns.org' },
            to: [{ email: lowerEmail }],
            subject: '注册验证码',
            htmlContent: `<p>你的注册验证码是：<strong>${code}</strong>，10分钟内有效。</p>`,
          }),
        });

        if (!res.ok) throw new Error('发信失败: ' + await res.text());
        return json({ success: true });
      }

      // 2. 注册（会存昵称）
      if (url.pathname === '/api/register' && request.method === 'POST') {
        const { email, code, password, nick } = await request.json();
        if (!email || !code || !password) throw new Error('参数不完整');
        const lowerEmail = email.toLowerCase();
        const nickname = (nick || '').trim();

        if (nickname.length > 20) throw new Error('昵称最多 20 个字');
        if (/[\[\]<>]/.test(nickname)) throw new Error('昵称不能包含 [ ] < > 这些符号');

        const record = await env.DB.prepare('SELECT * FROM otp_codes WHERE email = ? AND code = ?')
          .bind(lowerEmail, code).first();
        if (!record || record.expires_at < Date.now()) throw new Error('验证码错误或已过期');

        if (nickname) {
          const taken = await env.DB.prepare('SELECT email FROM users WHERE lower(nick) = lower(?)')
            .bind(nickname).first();
          if (taken) throw new Error('这个昵称已经被别人用了');
        }

        const password_hash = await hashPassword(password);
        await env.DB.prepare('INSERT INTO users (email, password_hash, created_at, nick) VALUES (?, ?, ?, ?)')
          .bind(lowerEmail, password_hash, Date.now(), nickname).run();

        const token = crypto.randomUUID();
        const sessionExpires = Date.now() + 7 * 24 * 60 * 60 * 1000;
        await env.DB.prepare('INSERT INTO sessions (token, email, expires_at) VALUES (?, ?, ?)')
          .bind(token, lowerEmail, sessionExpires).run();

        await env.DB.prepare('DELETE FROM otp_codes WHERE email = ?').bind(lowerEmail).run();

        return json({ token, nick: nickname });
      }

      // 3. 登录（新设备/新 IP 发提醒邮件）
      if (url.pathname === '/api/login' && request.method === 'POST') {
        const { email, password, ua } = await request.json();
        if (!email || !password) throw new Error('参数不完整');
        const lowerEmail = email.toLowerCase();

        const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(lowerEmail).first();
        if (!user) throw new Error('账号不存在，请先注册');

        const password_hash = await hashPassword(password);
        if (user.password_hash !== password_hash) throw new Error('密码错误');

        const token = crypto.randomUUID();
        const sessionExpires = Date.now() + 7 * 24 * 60 * 60 * 1000;
        await env.DB.prepare('INSERT INTO sessions (token, email, expires_at) VALUES (?, ?, ?)')
          .bind(token, lowerEmail, sessionExpires).run();

        // ---- 新设备 / 新 IP 检测 ----
        const cf = request.cf || {};
        const ip = request.headers.get('CF-Connecting-IP') || '';
        const fingerprint = (await sha256hex(ip + '|' + (ua || ''))).slice(0, 32);

        const known = await env.DB.prepare(
          'SELECT 1 FROM known_devices WHERE email = ? AND fingerprint = ?'
        ).bind(lowerEmail, fingerprint).first();

        if (!known) {
          await env.DB.prepare(
            'INSERT OR REPLACE INTO known_devices (email, fingerprint, ip, ua, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(lowerEmail, fingerprint, ip, ua || '', Date.now(), Date.now()).run();

          const location = [cf.city, cf.region, cf.country].filter(Boolean).join(', ') || '未知';
          ctx.waitUntil(sendLoginNotice(env, lowerEmail, {
            time: Date.now(),
            ip,
            location,
            device: parseUA(ua),
            asn: cf.asOrganization || '',
          }));
        } else {
          await env.DB.prepare(
            'UPDATE known_devices SET last_seen = ? WHERE email = ? AND fingerprint = ?'
          ).bind(Date.now(), lowerEmail, fingerprint).run();
        }

        return json({ token, nick: user.nick || '' });
      }

      // 4. 校验 Token
      if (url.pathname === '/api/check-token' && request.method === 'POST') {
        const { token } = await request.json();
        if (!token) throw new Error('缺少token');

        const session = await env.DB.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first();
        if (!session || session.expires_at < Date.now()) throw new Error('登录已过期');

        const user = await env.DB.prepare('SELECT nick FROM users WHERE email = ?').bind(session.email).first();

        return json({ email: session.email, valid: true, nick: (user && user.nick) || '' });
      }

      // 5. 修改昵称
      if (url.pathname === '/api/set-nick' && request.method === 'POST') {
        const { token, nick } = await request.json();
        if (!token) throw new Error('缺少token');

        const nickname = (nick || '').trim();
        if (!nickname) throw new Error('昵称不能为空');
        if (nickname.length > 20) throw new Error('昵称最多 20 个字');
        if (/[\[\]<>]/.test(nickname)) throw new Error('昵称不能包含 [ ] < > 这些符号');

        const session = await env.DB.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first();
        if (!session || session.expires_at < Date.now()) throw new Error('登录已过期');

        const taken = await env.DB.prepare('SELECT email FROM users WHERE lower(nick) = lower(?) AND email != ?')
          .bind(nickname, session.email).first();
        if (taken) throw new Error('这个昵称已经被别人用了');

        await env.DB.prepare('UPDATE users SET nick = ? WHERE email = ?')
          .bind(nickname, session.email).run();

        return json({ success: true, nick: nickname });
      }

      // 6. 图片上传（ImgBB）
      if (url.pathname === '/api/upload' && request.method === 'POST') {
        return json(await handleUpload(request, env));
      }

      // 7. 图片代理（浏览器加载用，绕开国内加载不出 i.ibb.co 的问题）
      if (url.pathname === '/api/image-proxy' && request.method === 'GET') {
        return await handleImageProxy(request);
      }

      return new Response('Not Found', { status: 404, headers: corsHeaders });

    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};

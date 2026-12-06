const https = require('https');

function req(u, opts = {}) {
  return new Promise((res) => {
    const r = https.request(u, { ...opts, rejectUnauthorized: false }, x => {
      const chunks = [];
      x.on('data', d => chunks.push(d));
      x.on('end', () => res({ status: x.statusCode, headers: x.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', e => res({ err: e.message }));
    r.setTimeout(20000, () => { r.destroy(); res({ err: 'timeout' }); });
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

(async () => {
  // 1. 无 key 时的错误结构（确认 error.message 的位置）
  const fd = new FormData();
  fd.append('image', new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }), 'x.png');
  const r = await fetch('https://api.imgbb.com/1/upload', { method: 'POST', body: fd });
  console.log('无 key ->', r.status, (await r.text()).slice(0, 300));

  const r2 = await fetch('https://api.imgbb.com/1/upload?key=deadbeef', { method: 'POST', body: fd });
  console.log('假 key ->', r2.status, (await r2.text()).slice(0, 300));

  // 2. 前端白名单域名确认：imgbb 的直链域名
  console.log('\nimgbb 直链域名一般是 i.ibb.co，探测:');
  for (const h of ['i.ibb.co', 'api.imgbb.com']) {
    await new Promise(r => require('dns').lookup(h, (e, a) => { console.log('  ', h, '->', e ? 'NX' : a); r(); }));
  }
})();

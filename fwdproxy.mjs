import net from 'node:net';
export function startForwardProxy(upstreamUrl){
  const u = new URL(upstreamUrl);
  const auth = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  const server = net.createServer((client)=>{
    let buf = Buffer.alloc(0);
    const onData = (chunk)=>{
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      client.removeListener('data', onData);
      const head = buf.slice(0, idx).toString();
      const rest = buf.slice(idx+4);
      const lines = head.split('\r\n');
      const [method, target] = lines[0].split(' ');
      const upstream = net.connect(Number(u.port||3128), u.hostname, ()=>{
        if (method === 'CONNECT') {
          upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\nProxy-Connection: keep-alive\r\n\r\n`);
          let ub = Buffer.alloc(0);
          const onUp = (c)=>{
            ub = Buffer.concat([ub,c]);
            const i2 = ub.indexOf('\r\n\r\n');
            if (i2===-1) return;
            upstream.removeListener('data', onUp);
            const statusLine = ub.slice(0,i2).toString().split('\r\n')[0];
            if (/ 200 /.test(statusLine)) {
              client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
              if (rest.length) upstream.write(rest);
              const leftover = ub.slice(i2+4);
              if (leftover.length) client.write(leftover);
              upstream.pipe(client); client.pipe(upstream);
            } else { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); upstream.end(); }
          };
          upstream.on('data', onUp);
        } else {
          // plain http absolute-form
          const headers = lines.slice(1).filter(l=>!/^proxy-/i.test(l));
          upstream.write(`${method} ${target} HTTP/1.1\r\n${headers.join('\r\n')}\r\nProxy-Authorization: ${auth}\r\nProxy-Connection: close\r\n\r\n`);
          if (rest.length) upstream.write(rest);
          upstream.pipe(client); client.pipe(upstream);
        }
      });
      upstream.on('error', ()=>{ try{client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');}catch{} });
    };
    client.on('data', onData);
    client.on('error', ()=>{});
  });
  return new Promise((resolve)=> server.listen(0,'127.0.0.1',()=>resolve({server, port: server.address().port})));
}

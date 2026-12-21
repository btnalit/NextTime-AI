// TCP forwarder: lets build containers reach this sandbox's local HTTPS proxy (only CONNECT-style use).
import net from 'node:net';
const [lport, thost, tport] = [Number(process.argv[2]), process.argv[3], Number(process.argv[4])];
net.createServer(c => { const u = net.connect(tport, thost); c.pipe(u); u.pipe(c); c.on('error',()=>u.destroy()); u.on('error',()=>c.destroy()); }).listen(lport, '0.0.0.0');

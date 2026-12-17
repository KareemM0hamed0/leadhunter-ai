const http=require('http'),fs=require('fs'),path=require('path');const app=require('./api/app');
http.createServer((req,res)=>{if(req.url.startsWith('/api/'))return app(req,res);
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(fs.readFileSync(path.join(__dirname,'index.html')))}).listen(process.env.PORT||3000,()=>console.log('LeadHunter AI on http://localhost:'+(process.env.PORT||3000)));

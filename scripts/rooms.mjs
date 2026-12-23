#!/usr/bin/env node
// Loopback WebSocket endpoint for scripts/serve.py. The parent provides the
// same-origin check and tunnels only /multiplayer upgrades. Exit on parent EOF.
import fs from "node:fs";
import http from "node:http";
import { WebSocketServer } from "ws";
import { LobbyRoom, MAX_MESSAGE, ROOM_PATH, acceptMessage } from "../rooms/service.mjs";

const module = new WebAssembly.Module(fs.readFileSync(new URL("../work/network_lobby/network_lobby.wasm",import.meta.url)));
const rooms=new Map();
const server=http.createServer((req,res)=>{
  if (req.url === "/multiplayer/rooms" && req.method === "GET") {
    const list = [];
    for (const [code, room] of rooms) {
      const info = room.summary(code);
      if (info) list.push(info);
    }
    list.sort((a, b) =>
      Number(a.phase !== "lobby") - Number(b.phase !== "lobby") ||
      (b.updatedAt || 0) - (a.updatedAt || 0)
    );
    const body = JSON.stringify({ rooms: list });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
    return;
  }
  const delCode = req.method === "DELETE" ? ROOM_PATH.exec(req.url || "")?.[1] : null;
  if (delCode) {
    const existing = rooms.get(delCode);
    if (existing) {
      rooms.delete(delCode);
      existing.destroy("This room was deleted.");
    }
    const body = JSON.stringify({ deleted: true, code: delCode });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});
const wss=new WebSocketServer({noServer:true,maxPayload:MAX_MESSAGE,perMessageDeflate:false});
server.on("upgrade",(req,socket,head)=>{
  const code=ROOM_PATH.exec(req.url)?.[1];
  if(!code || req.headers.origin!=="http://127.0.0.1" || req.method!=="GET"){
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req,socket,head,ws=>{
    const openTimer=setTimeout(()=>ws.close(4000,"Join timed out"),10000);
    let room;
    const budget={};
    ws.on("message",(data,binary)=>{
      if(!acceptMessage(budget,binary))return ws.close(4008,"Too many messages");
      clearTimeout(openTimer);
      try {
        room??=rooms.get(code)??new LobbyRoom(module);
        room.message(ws,binary?data:data.toString("utf8"));
        if(room.size)rooms.set(code,room);
      } catch(err) {console.error("Room error",err.message);ws.close(4011,"Session error")}
    });
    ws.on("error",()=>ws.terminate());
    ws.on("close",()=>{
      clearTimeout(openTimer);
      if(room) {
        room.disconnect(ws);
        if(!room.size && rooms.get(code)===room)rooms.delete(code);
      }
    });
  });
});
server.listen(0,"127.0.0.1",()=>process.stdout.write(JSON.stringify({port:server.address().port})+"\n"));
process.stdin.on("end",()=>process.exit(0));
process.stdin.resume();

/* Prueba de Telegram: muestra el número de su chat (TELEGRAM_CHAT_ID) y envía un mensaje de prueba.
   Antes de ejecutarlo, abra su bot en Telegram y envíele cualquier mensaje (por ejemplo "hola"). */
const t = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
(async () => {
  if (!t) { console.log('Falta el secreto TELEGRAM_BOT_TOKEN.'); process.exit(1); }
  const u = await (await fetch(`https://api.telegram.org/bot${t}/getUpdates`)).json();
  if (!u.ok) { console.log('El token del bot no es válido:', u.description); process.exit(1); }
  const chats = [...new Map((u.result || []).map(x => (x.message || x.channel_post || {}).chat).filter(Boolean).map(c => [c.id, c])).values()];
  if (chats.length) { console.log('Chats que le han escrito al bot (copie el número como TELEGRAM_CHAT_ID):'); chats.forEach(c => console.log('   TELEGRAM_CHAT_ID =', c.id, '·', c.first_name || c.title || '', c.username ? '@' + c.username : '')); }
  else console.log('Todavía nadie le ha escrito al bot. Abra su bot en Telegram, envíele "hola" y vuelva a ejecutar esta prueba.');
  if (chat) { const r = await (await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: '✅ Radar de ofertas Amazon conectado. Aquí llegarán las alarmas de ofertas excepcionales y relámpago.' }) })).json();
    console.log(r.ok ? 'Mensaje de prueba enviado: revise Telegram.' : 'No se pudo enviar: ' + r.description); if (!r.ok) process.exit(1); }
})();

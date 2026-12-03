// Lance le serveur en local pour tester : node tools/dev-server.js (base dans ./data)
process.env.PORT ||= '5191';
await import('../server/server.js');

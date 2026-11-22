// Lance le serveur en local pour tester : node tools/dev-server.js  (mot de passe : test-local-1234)
process.env.APP_PASSWORD ||= 'test-local-1234';
process.env.PORT ||= '5191';
await import('../server/server.js');

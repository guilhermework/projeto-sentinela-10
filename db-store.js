// Banco compartilhado entre instâncias (Postgres), usado quando DATABASE_URL existe.
//
// Na Vercel cada instância tem a própria pasta temporária, então o que uma gravava
// a outra não via. Com DATABASE_URL (ou POSTGRES_URL), o banco inteiro fica numa linha
// JSONB do Postgres e todas as instâncias leem e gravam no mesmo lugar.
//
// Cada requisição /api recebe uma cópia do banco. Requisições que alteram dados
// (POST, PATCH, PUT, DELETE) travam a linha com FOR UPDATE até a resposta sair, então
// duas gravações ao mesmo tempo esperam uma pela outra em vez de se sobrescreverem.
// A gravação é confirmada antes de a resposta chegar a quem pediu.

const { AsyncLocalStorage } = require('async_hooks');

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
const enabled = Boolean(DATABASE_URL);
const requestDb = new AsyncLocalStorage();
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

let pool = null;
let ready = null;

function getPool() {
  if (pool) return pool;
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: local ? false : { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 10000
  });
  // O banco pode encerrar conexões ociosas (o Neon suspende após minutos sem uso).
  // Sem este handler o erro derruba o processo; com ele o pool abre outra conexão.
  pool.on('error', error => console.error('Conexão ociosa com o Postgres encerrada:', error.message));
  return pool;
}

// Na primeira requisição de cada instância: cria a tabela e aplica `prepare`
// (dados iniciais e ajustes) ao banco gravado, como o servidor fazia ao iniciar.
function init(prepare) {
  if (ready) return ready;
  ready = (async () => {
    const client = await getPool().connect();
    try {
      await client.query('CREATE TABLE IF NOT EXISTS sentinela_db (id INT PRIMARY KEY, data JSONB NOT NULL)');
      await client.query('BEGIN');
      await client.query("INSERT INTO sentinela_db (id, data) VALUES (1, '{}') ON CONFLICT (id) DO NOTHING");
      // Trava a linha como qualquer gravação: sem isso, uma instância nova podia ler o banco,
      // outra gravar um cadastro, e a nova devolver a cópia antiga por cima, apagando-o.
      const { rows } = await client.query('SELECT data FROM sentinela_db WHERE id = 1 FOR UPDATE');
      const before = JSON.stringify(rows[0].data);
      const after = JSON.stringify(prepare(JSON.parse(before)));
      if (after !== before) {
        await client.query('UPDATE sentinela_db SET data = $1 WHERE id = 1', [after]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  })().catch(error => {
    ready = null; // tenta de novo na próxima requisição
    throw error;
  });
  return ready;
}

// Banco da requisição atual, ou null fora de uma requisição com Postgres.
function current() {
  return requestDb.getStore() || null;
}

function middleware(prepare) {
  return async (req, res, next) => {
    let client = null;
    try {
      await init(prepare);

      if (READ_METHODS.has(req.method)) {
        const { rows } = await getPool().query('SELECT data FROM sentinela_db WHERE id = 1');
        return requestDb.run({ db: rows[0].data, dirty: false }, next);
      }

      client = await getPool().connect();
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT data FROM sentinela_db WHERE id = 1 FOR UPDATE');
      const ctx = { db: rows[0].data, dirty: false };
      const tx = client;
      client = null;

      let closed = false;
      const finish = async commit => {
        if (closed) return;
        closed = true;
        try {
          if (commit && ctx.dirty) {
            await tx.query('UPDATE sentinela_db SET data = $1 WHERE id = 1', [JSON.stringify(ctx.db)]);
          }
          await tx.query(commit ? 'COMMIT' : 'ROLLBACK');
          tx.release();
        } catch (error) {
          await tx.query('ROLLBACK').catch(() => {});
          tx.release(true);
          throw error;
        }
      };

      // A resposta só sai depois que a gravação foi confirmada no banco.
      const originalEnd = res.end;
      res.end = function (...args) {
        res.end = originalEnd;
        finish(true).then(
          () => originalEnd.apply(res, args),
          error => {
            console.error('Falha ao gravar no Postgres:', error);
            if (res.headersSent) return res.destroy(error);
            const body = JSON.stringify({ error: 'Erro ao gravar os dados. Tente novamente.' });
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Length', Buffer.byteLength(body));
            res.removeHeader('ETag');
            originalEnd.call(res, body);
          }
        );
        return res;
      };
      // Conexão encerrada sem resposta: desfaz e libera a trava.
      res.on('close', () => { finish(false).catch(() => {}); });

      return requestDb.run(ctx, next);
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
      next(error);
    }
  };
}

module.exports = { enabled, current, middleware };

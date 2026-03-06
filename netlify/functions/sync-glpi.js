// netlify/functions/sync-glpi.js
// Sincroniza tickets GLPI → Azure via polling (sem precisar de webhook no GLPI)

const { db } = require('./_firebase');

const HEADERS = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };

// ── Helpers GLPI ──────────────────────────────────────────────────────────────

async function glpiInitSession(config) {
  const { glpiUrl, glpiAppToken, glpiUserToken, glpiLogin, glpiPassword } = config;

  if (!glpiUrl) throw new Error('URL do GLPI não configurada');
  if (!glpiAppToken) throw new Error('App Token do GLPI não configurado');

  const headers = {
    'App-Token': glpiAppToken,
    'Content-Type': 'application/json',
  };

  if (glpiUserToken) {
    headers['Authorization'] = `user_token ${glpiUserToken}`;
  } else if (glpiLogin && glpiPassword) {
    headers['Authorization'] = `Basic ${Buffer.from(`${glpiLogin}:${glpiPassword}`).toString('base64')}`;
  } else {
    throw new Error('Informe User Token ou Login/Senha do GLPI');
  }

  const res = await fetch(`${glpiUrl}/apirest.php/initSession`, { method: 'GET', headers });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`GLPI initSession falhou (${res.status}): ${txt.substring(0, 200)}`);
  }

  const data = await res.json();
  if (!data.session_token) throw new Error('GLPI não retornou session_token');
  return data.session_token;
}

async function glpiKillSession(glpiUrl, appToken, sessionToken) {
  try {
    await fetch(`${glpiUrl}/apirest.php/killSession`, {
      method: 'GET',
      headers: { 'App-Token': appToken, 'Session-Token': sessionToken },
    });
  } catch (_) {}
}

async function glpiGetTickets(glpiUrl, appToken, sessionToken) {
  // Busca os 50 tickets mais recentes ordenados por data de modificação
  const url = `${glpiUrl}/apirest.php/Ticket?expand_dropdowns=true&get_hateoas=false&range=0-49&order=DESC&sort=19`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'App-Token': appToken,
      'Session-Token': sessionToken,
    },
  });

  // 206 = resposta parcial, também é válida
  if (res.status === 200 || res.status === 206) {
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  if (res.status === 401) throw new Error('Sessão GLPI expirou');
  return [];
}

async function glpiGetFollowups(glpiUrl, appToken, sessionToken, ticketId) {
  const res = await fetch(
    `${glpiUrl}/apirest.php/Ticket/${ticketId}/ITILFollowup?range=0-99`,
    { method: 'GET', headers: { 'App-Token': appToken, 'Session-Token': sessionToken } }
  );
  if (res.status === 200 || res.status === 206) {
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }
  return [];
}

async function glpiAddFollowup(glpiUrl, appToken, sessionToken, ticketId, content) {
  const res = await fetch(`${glpiUrl}/apirest.php/Ticket/${ticketId}/ITILFollowup`, {
    method: 'POST',
    headers: {
      'App-Token': appToken,
      'Session-Token': sessionToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      input: { items_id: parseInt(ticketId), itemtype: 'Ticket', content, is_private: 0 },
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`GLPI addFollowup (${res.status}): ${txt.substring(0, 150)}`);
  }
  return res.json();
}

// ── Helpers Azure ─────────────────────────────────────────────────────────────

function azureHeaders(pat) {
  return {
    'Authorization': `Basic ${Buffer.from(`:${pat}`).toString('base64')}`,
    'Content-Type': 'application/json',
  };
}

async function azureCreateWorkItem(config, ticket) {
  const { azureOrg, azureProject, azurePat, azureWorkItemType, azureAreaPath, azureIterationPath } = config;
  const type = encodeURIComponent(azureWorkItemType || 'Task');

  const patchBody = [
    { op: 'add', path: '/fields/System.Title', value: `[GLPI #${ticket.id}] ${ticket.name || 'Sem título'}` },
    {
      op: 'add', path: '/fields/System.Description',
      value: `<b>Chamado GLPI #${ticket.id}</b><br/><b>Status:</b> ${ticket.status || ''}<br/><b>Prioridade:</b> ${ticket.priority || ''}<br/><hr/>${ticket.content || ''}`,
    },
    { op: 'add', path: '/fields/System.Tags', value: `GLPI;glpi-id-${ticket.id}` },
  ];

  if (azureAreaPath) patchBody.push({ op: 'add', path: '/fields/System.AreaPath', value: azureAreaPath });
  if (azureIterationPath) patchBody.push({ op: 'add', path: '/fields/System.IterationPath', value: azureIterationPath });

  const res = await fetch(
    `https://dev.azure.com/${azureOrg}/${azureProject}/_apis/wit/workitems/$${type}?api-version=7.1`,
    {
      method: 'POST',
      headers: { ...azureHeaders(azurePat), 'Content-Type': 'application/json-patch+json' },
      body: JSON.stringify(patchBody),
    }
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Azure createWorkItem (${res.status}): ${txt.substring(0, 200)}`);
  }
  return res.json();
}

async function azureGetComments(config, workItemId) {
  const { azureOrg, azureProject, azurePat } = config;
  const res = await fetch(
    `https://dev.azure.com/${azureOrg}/${azureProject}/_apis/wit/workitems/${workItemId}/comments?api-version=7.1-preview.3`,
    { method: 'GET', headers: azureHeaders(azurePat) }
  );
  if (!res.ok) return [];
  const data = await res.json();
  return data.comments || [];
}

async function azureAddComment(config, workItemId, text) {
  const { azureOrg, azureProject, azurePat } = config;
  const res = await fetch(
    `https://dev.azure.com/${azureOrg}/${azureProject}/_apis/wit/workitems/${workItemId}/comments?api-version=7.1-preview.3`,
    {
      method: 'POST',
      headers: azureHeaders(azurePat),
      body: JSON.stringify({ text }),
    }
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Azure addComment (${res.status}): ${txt.substring(0, 150)}`);
  }
  return res.json();
}

// ── Sync principal ────────────────────────────────────────────────────────────

async function runSync() {
  // 1. Carrega configuração
  const configSnap = await db.get('config', 'integration');
  if (!configSnap.exists) {
    throw new Error('Configuração não encontrada. Salve as configurações primeiro.');
  }
  const config = configSnap.data();

  // 2. Carrega estado anterior
  const stateSnap = await db.get('sync_state', 'last_sync');
  const state = stateSnap.exists ? stateSnap.data() : {};
  const knownFollowups = new Set(state.knownFollowups || []);
  const knownAzureComments = new Set(state.knownAzureComments || []);

  const stats = { ticketsProcessed: 0, workItemsCreated: 0, followupsSynced: 0, azureCommentsSynced: 0, errors: [] };

  // 3. Abre sessão GLPI
  const sessionToken = await glpiInitSession(config);

  try {
    // 4. Busca tickets do GLPI
    const tickets = await glpiGetTickets(config.glpiUrl, config.glpiAppToken, sessionToken);
    stats.ticketsProcessed = tickets.length;

    for (const ticket of tickets) {
      try {
        const glpiId = String(ticket.id);

        // Verifica mapeamento existente
        const existingMaps = await db.query('ticket_mappings', 'glpiId', '==', glpiId);
        let azureId;

        if (existingMaps.length === 0) {
          // Cria novo Work Item no Azure
          const azureItem = await azureCreateWorkItem(config, ticket);
          azureId = String(azureItem.id);

          await db.add('ticket_mappings', { glpiId, azureId });
          await db.add('sync_logs', {
            type: 'glpi_to_azure',
            status: 'success',
            details: { action: 'created', glpiId, azureId, ticketName: ticket.name },
          });
          stats.workItemsCreated++;
        } else {
          azureId = existingMaps[0].data().azureId;
        }

        // 5. Followups GLPI → Azure
        const followups = await glpiGetFollowups(config.glpiUrl, config.glpiAppToken, sessionToken, ticket.id);
        for (const fu of followups) {
          const key = `glpi-${glpiId}-fu-${fu.id}`;
          if (knownFollowups.has(key)) continue;

          await azureAddComment(config, azureId, `<b>[GLPI Followup]</b><br/>${fu.content || ''}`);
          knownFollowups.add(key);
          stats.followupsSynced++;
        }

        // 6. Comentários Azure → GLPI
        const azureComments = await azureGetComments(config, azureId);
        for (const comment of azureComments) {
          const key = `azure-${azureId}-c-${comment.id}`;
          if (knownAzureComments.has(key)) continue;

          // Ignora comentários que já vieram do GLPI (evita loop)
          const text = comment.text || '';
          if (text.includes('[GLPI') || text.includes('GLPI Followup')) {
            knownAzureComments.add(key);
            continue;
          }

          const author = comment.createdBy?.displayName || 'Azure DevOps';
          await glpiAddFollowup(
            config.glpiUrl, config.glpiAppToken, sessionToken,
            ticket.id,
            `[Azure DevOps - ${author}]:\n${text.replace(/<[^>]*>/g, '')}`
          );
          knownAzureComments.add(key);
          stats.azureCommentsSynced++;
        }

      } catch (ticketErr) {
        stats.errors.push({ glpiId: ticket.id, error: ticketErr.message });
      }
    }

    // 7. Salva estado atualizado (mantém máx 1000 chaves)
    await db.set('sync_state', 'last_sync', {
      lastSync: new Date().toISOString(),
      knownFollowups: [...knownFollowups].slice(-1000),
      knownAzureComments: [...knownAzureComments].slice(-1000),
    });

  } finally {
    await glpiKillSession(config.glpiUrl, config.glpiAppToken, sessionToken);
  }

  return stats;
}

// ── Handler ───────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: HEADERS, body: '' };

  try {
    const stats = await runSync();

    await db.add('sync_logs', {
      type: 'polling_sync',
      status: 'success',
      details: { ...stats, triggeredBy: event.httpMethod === 'POST' ? 'manual' : 'scheduled' },
    }).catch(() => {});

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ ok: true, stats }),
    };
  } catch (err) {
    console.error('[sync-glpi] ERRO:', err.message);

    await db.add('sync_logs', {
      type: 'polling_sync',
      status: 'error',
      details: { error: err.message },
    }).catch(() => {});

    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: err.message }),
    };
  }
};

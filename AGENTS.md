# Diretrizes técnicas do projeto

## Propósito

Este projeto monitora limites de uso do ChatGPT/Codex para uma única conta e
os exibe como um indicador no painel superior do GNOME.

Leia `docs/prd.md` antes de alterar arquitetura, escopo ou fluxos de
autenticação.

## Plataforma e interface

- Plataforma-alvo: Linux com GNOME em sessão Wayland.
- A interface principal é uma extensão GNOME Shell escrita em JavaScript
  (GJS), e não uma aplicação GTK.
- O indicador deve ser integrado ao painel do GNOME e abrir um menu/popover
  ancorado ao ícone, seguindo o padrão visual nativo.
- Não use cores, modo escuro/claro ou CSS que imponham um tema próprio. Use os
  componentes e estilos do GNOME Shell para respeitar automaticamente o tema
  do sistema.
- Não use tray/StatusNotifier/AppIndicator legado para a interface principal.
- Uma janela GTK 4, caso venha a existir, é complementar (por exemplo,
  preferências) e não substitui o indicador do painel.

## Componentes previstos

1. **Extensão GNOME Shell (GJS)**
   - Exibe ícone, menu de limites, última atualização e estado de sessão.
   - Oferece atualização manual e reautenticação.
   - Não armazena nem manipula tokens diretamente.

2. **Serviço local de usuário**
   - Iniciado por `systemd --user`.
   - Consulta periodicamente o endpoint de uso e mantém cache local restrito.
   - Implementa backoff e comunica estados à extensão.
   - A tecnologia definitiva deve ser JavaScript compatível com o ambiente
     escolhido; não introduza dependências de navegador para o polling.

3. **Host de Native Messaging**
   - Recebe apenas mensagens da extensão de navegador autorizada.
   - Recebe o token renovado durante a reautenticação e o salva no Keyring.

4. **Extensão de navegador no perfil isolado**
   - Restrita ao domínio `chatgpt.com`.
   - Usada exclusivamente para transferir uma sessão renovada ao host nativo.
   - Não deve exibir, registrar ou persistir o token.

## Dados e autenticação

- Endpoint atual de consulta:
  `GET https://chatgpt.com/backend-api/wham/usage`.
- A consulta usa `Authorization: Bearer <access token>`.
- Não dependa de cookies, fingerprint, device ID ou `chatgpt-account-id` para
  a consulta, salvo se testes futuros demonstrarem que isso se tornou
  indispensável.
- Guarde segredos exclusivamente no GNOME Keyring/libsecret.
- Tokens, cookies, cabeçalhos de autorização, IDs de conta, e-mails e respostas
  brutas não podem ir para logs, arquivos de configuração, cache, terminal,
  mensagens de erro ou Git.
- Trate `401` e `403` como sessão expirada: interrompa polling, exponha o
  estado à interface e aguarde reautenticação manual.
- Não automatize login, 2FA, CAPTCHA ou desafios de segurança.

## Atualização e cache

- Intervalo normal: 2 minutos.
- O menu deve indicar quando ocorreu a última atualização.
- Diante de falhas transitórias, retenha o último dado conhecido, sinalize que
  está desatualizado e use backoff.
- A interface deve tolerar campos ausentes ou mudanças de formato na resposta
  da API interna.

## Limites de escopo

- Não enviar telemetria, credenciais ou dados de uso para terceiros.
- Não tentar burlar mecanismos do ChatGPT, Cloudflare ou do navegador.
- Não implementar funcionalidades de chat, geração de código ou gestão da
  conta ChatGPT.
- Não presumir que o endpoint interno é estável ou oficialmente suportado.

## Qualidade e segurança

- Prefira IPC local com permissões mínimas; valide todas as mensagens entre os
  componentes.
- Nunca registre valores secretos, inclusive em logs de depuração.
- Documente permissões adicionais e mudanças de arquitetura no PRD antes de
  implementá-las.

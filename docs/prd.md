# PRD — Monitor de limites do ChatGPT/Codex

## Resumo

Aplicativo local para GNOME que consulta periodicamente os limites de uso do
ChatGPT/Codex e os apresenta em um popup da barra superior. O aplicativo é
voltado a uma única conta, executa integralmente na máquina do usuário e não
envia dados a serviços de terceiros.

Após uma autenticação inicial, o serviço faz uma consulta direta ao endpoint
interno de uso do ChatGPT a cada dois minutos. O navegador é usado somente
quando for necessária uma reautenticação manual.

## Objetivos

- Exibir limites de uso, percentual utilizado e horários de redefinição
  disponíveis na resposta de uso.
- Manter os dados exibidos atualizados em intervalos de dois minutos.
- Indicar claramente a data/hora da última atualização e falhas de consulta.
- Permitir reautenticação manual simples quando a sessão expirar.
- Manter credenciais fora de arquivos, logs e interface visual.

## Decisões tomadas

### Consulta de uso

- O serviço local consultará `https://chatgpt.com/backend-api/wham/usage`.
- A autenticação da consulta usa o access token no cabeçalho `Authorization:
  Bearer …`.
- O token bearer foi suficiente no teste realizado no contexto autenticado;
  cookies de sessão, `chatgpt-account-id`, identificador de dispositivo e
  fingerprint não serão requisitos do cliente de consulta.
- A resposta será normalizada e armazenada em um cache local restrito para
  consumo pelo popup.
- A aplicação consultará a cada dois minutos enquanto estiver autenticada.
- Ao receber `401` ou `403`, ela interromperá as consultas periódicas e
  exibirá o estado de sessão expirada.

### Autenticação e reautenticação

- Um perfil Brave dedicado e isolado será usado exclusivamente para a conta
  ChatGPT monitorada.
- Ao escolher **Reautenticar**, o aplicativo abrirá esse perfil em uma página
  de login do ChatGPT.
- A implementação do Marco 2 mantém somente caminhos não sensíveis em
  `~/.config/widget-usage/config.json` e usa um diretório dedicado sob
  `~/.config/widget-usage/profiles/`. O serviço valida os caminhos e inicia o
  executável por `Gio.Subprocess`, sem shell, URL arbitrária ou argumentos
  vindos do IPC.
- O usuário concluirá manualmente login, 2FA, CAPTCHA e demais verificações.
- Uma extensão mínima instalada somente nesse perfil entregará o novo access
  token a um host nativo via Native Messaging.
- O host nativo salvará o token no GNOME Keyring/libsecret e notificará o
  serviço de consulta.
- A extensão terá acesso restrito a `chatgpt.com`; o host aceitará mensagens
  apenas da extensão autorizada.
- O token não será impresso, persistido em texto plano, incluído em relatórios
  de erro ou exposto no popup.

### Ponte do perfil isolado

- A extensão Chromium/Brave é Manifest V3 e tem somente a permissão
  `nativeMessaging`, host permission `https://chatgpt.com/*` e um content
  script no mesmo padrão de origem. O ID fixo da extensão é
  `ipjlpgdkmejeppkbnaijbhkljpdolodj`; ele é derivado da chave pública
  embutida no manifesto e é usado como a origem autorizada real do host.
- A transferência só começa quando o usuário clica na ação da extensão enquanto
  está em `https://chatgpt.com`. O content script faz uma única requisição
  same-origin a `/api/auth/session`, lê somente `accessToken` da resposta em
  memória e envia a mensagem ao service worker. A extensão não lê, copia ou
  armazena cookies, nem acessa outras origens.
- O host aceita uma única mensagem Native Messaging de até 64 KiB, com chaves
  exatas, token ASCII imprimível de até 16 KiB e framing little-endian. O
  manifesto gerado durante a instalação fica em
  `NativeMessagingHosts/` do diretório de dados padrão do Brave, não no
  `--user-data-dir` dedicado: o Brave sobrescreve o diretório de descoberta
  para `~/.config/BraveSoftware/Brave-Browser[-Beta|-Nightly]` (ou
  `XDG_CONFIG_HOME`). O manifesto contém o caminho absoluto instalado do host
  e somente a origem da extensão acima. A extensão continua no
  `--user-data-dir` dedicado.
- O host nativo envia o valor diretamente ao Secret Service por stdin de
  `secret-tool`; o host Flatpak usa a API de `libsecret` do runtime. Em ambos
  os casos, o token não é incluído em argumentos, saída, logs, arquivos ou
  IPC. Depois do armazenamento, o host envia somente
  `{"command":"credentials-updated"}` ao socket local `0600`; falha dessa
  notificação não desfaz a credencial armazenada, mas retorna apenas o código
  fixo `service-unavailable` à extensão para feedback seguro; nenhum detalhe
  sensível é exibido.

### Brave distribuído como Flatpak

- Quando `com.brave.Browser` for a única instalação detectada, o configurador
  usa `flatpak run com.brave.Browser` somente para abrir o navegador; ele não
  usa `flatpak-spawn --host`, `--filesystem=home` nem concede acesso ao host.
- O perfil dedicado, a extensão, o manifesto Native Messaging e uma cópia do
  host ficam em `~/.var/app/com.brave.Browser/`, que já é visível ao próprio
  aplicativo. O manifesto mantém a mesma origem fixa e a mesma lista mínima de
  permissões.
- O host roda dentro da sandbox com o Python e `libsecret` do runtime. Como o
  runtime não fornece `secret-tool`, o host chama a API síncrona de `libsecret`
  diretamente sobre o barramento de sessão já permitido para
  `org.freedesktop.secrets`; o token continua somente em memória e no Secret
  Service.
- O serviço mantém o socket normal para a extensão GNOME e um segundo socket
  `0600` em `~/.var/app/com.brave.Browser/data/widget-usage/` para a notificação
  do host Flatpak. A unidade `systemd --user` tem apenas exceções de escrita
  condicionais para os diretórios `config/widget-usage` e
  `data/widget-usage`; nenhum privilégio Flatpak adicional é configurado.

### Lançamento e ativação da janela

- O serviço não trata a criação do processo `flatpak` como prova de que uma
  janela ficou visível. O comando fixo do Brave é iniciado por uma unidade
  transitória `systemd --user` do tipo `exec`, fora do namespace restrito do
  serviço monitor (`ProtectHome`/`PrivateTmp`). A unidade recebe somente um
  conjunto explícito de variáveis gráficas; não usa shell, `flatpak-spawn`,
  `--filesystem` ou permissões Flatpak adicionais.
- O serviço considera a solicitação aceita somente quando o gerenciador de
  usuário confirma a execução do launcher dentro de um limite curto. Falhas do
  gerenciador e timeout retornam códigos acionáveis, sem incluir saída do
  processo.
- A proteção de instância única é específica ao caminho canônico do perfil:
  uma trava `flock` local, com arquivo 0600 fora do perfil, coalesce chamadas
  concorrentes, e o nome da unidade transitória é determinístico para o mesmo
  perfil. A trava não lista, abre ou inspeciona arquivos do perfil, cookies ou
  segredos, e é liberada automaticamente pelo kernel quando o launcher termina.
- Depois da resposta IPC, a extensão GNOME registra as janelas Brave já
  existentes, prefere uma nova janela e, quando o Brave reutiliza a instância
  do perfil, ativa uma janela existente com `Main.activateWindow()` através do
  Shell. O sucesso visual só é mostrado após uma janela ser encontrada e
  ativada; se nenhuma aparecer, a interface instrui o usuário a verificar a
  unidade `systemd --user`, a sessão gráfica e o perfil dedicado.
- A URL continua constante (`https://chatgpt.com/`) e o perfil continua sendo
  passado somente como argumento validado. O fluxo não preenche login nem
  controla desafios de segurança. A ativação pode ainda ser limitada por
  políticas do compositor ou por falha do próprio Brave; nesses casos o
  aplicativo reporta a confirmação ausente em vez de alegar sucesso.

### Interface e execução

- Um serviço de usuário `systemd` será iniciado com a sessão do GNOME.
- O popup da barra superior exibirá os dados mais recentes do cache e o
  horário da coleta.
- Se a coleta falhar, a interface preservará o último dado conhecido e
  mostrará que ele está desatualizado.
- Erros transitórios terão backoff; a aplicação não fará tentativas agressivas
  ou em loop.

### Primeira etapa de implementação

- O serviço será executado em GJS com Soup 3 e consultará o endpoint
  diretamente, sem cookies, proxy externo, telemetria ou outro destino.
- A extensão GNOME Shell consumirá estado por um socket Unix em
  `$XDG_RUNTIME_DIR/widget-usage/widget-usage.sock`, com modo `0600`. As
  mensagens IPC terão comandos explícitos e resposta somente com estado
  normalizado. Após gravar uma credencial, o host poderá enviar somente o
  comando `credentials-updated`, sem token ou outro payload secreto, para que
  o serviço releia o GNOME Keyring e consulte imediatamente.
- O cache ficará em `$XDG_STATE_HOME/widget-usage/state.json` (ou no diretório
  de estado do usuário), com modo `0600`, contendo somente uma lista explícita
  de campos de uso, limites e redefinição. O cache será revalidado antes de
  ser exibido.
- A unidade `systemd --user` usará `UMask=0077`, `NoNewPrivileges`,
  `PrivateTmp`, `ProtectSystem=strict`, `ProtectHome=read-only` e diretórios
  de runtime/estado gerenciados pelo systemd.
- O host Native Messaging aceitará somente uma mensagem framed com tipo e
  token válidos, persistirá o token via Secret Service e retornará apenas
  `{"ok":true}` em framing nativo após sucesso. Não haverá resposta contendo
  token nem automação de login.

O serviço possui exceções de escrita limitadas às áreas locais de configuração
e integração necessárias para permitir que o Brave mantenha o perfil dedicado
e que o host Flatpak notifique o serviço. O serviço não lê, copia ou registra
os arquivos do perfil; cookies e tokens continuam fora do escopo do aplicativo.

## User stories

1. **Como usuário**, quero ver no popup os limites principais e o tempo/data
   de redefinição para saber quanto ainda posso usar do ChatGPT/Codex.
2. **Como usuário**, quero que os valores sejam atualizados automaticamente a
   cada dois minutos para não precisar abrir o ChatGPT.
3. **Como usuário**, quero ver quando os dados foram atualizados pela última
   vez para avaliar se ainda são atuais.
4. **Como usuário**, quero receber uma indicação clara quando minha sessão
   expirar para saber por que os limites não estão sendo atualizados.
5. **Como usuário**, quero um botão de reautenticação que abra o perfil
   isolado correto para eu concluir o login sem digitar credenciais no app.
6. **Como usuário**, quero que o aplicativo volte a atualizar os limites após
   a autenticação ser concluída, sem configuração manual de tokens.
7. **Como usuário**, quero que minhas credenciais permaneçam protegidas no
   armazenamento seguro do sistema.

## Fora de escopo / o projeto não deve

- Não deve automatizar preenchimento de login, 2FA, CAPTCHA ou aprovação de
  segurança.
- Não deve tentar contornar proteções do ChatGPT, Cloudflare ou do navegador.
- Não deve extrair ou gravar cookies de sessão em arquivos de texto, banco de
  dados, logs, terminal ou repositório.
- Não deve exibir bearer tokens, identificadores de conta, e-mail ou outros
  dados sensíveis na interface.
- Não deve enviar tokens, respostas de uso ou telemetria para servidores de
  terceiros.
- Não deve executar consultas em frequência superior à definida sem uma
  decisão explícita de produto.
- Não deve controlar, modificar ou encerrar sessões do ChatGPT além do fluxo
  de autenticação iniciado pelo próprio usuário.
- Não deve assumir que o endpoint interno é estável ou oficialmente
  suportado; falhas por alterações do ChatGPT devem ser tratadas de modo
  explícito e seguro.

## Riscos e premissas

- O endpoint é interno e pode mudar formato, autenticação ou disponibilidade
  sem aviso.
- O access token expira e a renovação requer reautenticação pelo usuário.
- A disponibilidade de campos depende do plano e da conta; a interface deve
  lidar com campos ausentes.
- O GNOME Keyring deve estar disponível e desbloqueado na sessão do usuário.

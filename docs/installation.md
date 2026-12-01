# Instalação, configuração e remoção local

O serviço e a extensão são instalados para o usuário atual, sem `sudo`. A
reautenticação do Marco 2 somente abre uma página no perfil Brave dedicado; não
há login, 2FA, CAPTCHA ou transferência automática de token.

## Escopo e privacidade da v1

Esta primeira versão monitora exclusivamente os limites de uso do **ChatGPT e
Codex**. Ela não oferece chat, administração de conta ou integração com outros
serviços.

Toda a ferramenta é executada localmente (*self-hosted*): não existe backend do
Widget Usage, telemetria ou conta de produto. Dados de uso e credenciais não
são enviados ao projeto ou a terceiros. A única conexão externa é a consulta
direta do computador do usuário a `chatgpt.com` para obter os limites.

As credenciais ficam exclusivamente no GNOME Keyring da máquina do usuário. O
aplicativo mantém apenas um cache local, com permissões restritas e dados de
uso normalizados, para exibir o último estado conhecido. Ele não grava tokens,
cookies, e-mails, IDs de conta ou respostas brutas.

## Requisitos

- sessão GNOME com `systemd --user` e `systemd-run`;
- `systemctl`, `gjs` e `secret-tool` disponíveis;
- `python3` para o diagnóstico;
- Brave nativo instalado, com executável cujo nome final seja `brave`,
  `brave-browser`, `brave-browser-beta`, `brave-browser-nightly` ou
  `brave-browser-stable`, **ou** o Flatpak `com.brave.Browser`;
- GNOME Shell 45, 46, 47 ou 51 para a extensão declarada.

## Instalar

No diretório do projeto, como o usuário da sessão GNOME:

```sh
./scripts/install.sh
```

O instalador:

1. copia o serviço para `~/.local/share/widget-usage/service/`;
2. instala o host Native Messaging em
   `~/.local/share/widget-usage/native-host/`;
3. instala os arquivos da extensão Chromium/Brave em
   `~/.local/share/widget-usage/browser-extension/`;
4. instala `widget-usage.service` em `~/.config/systemd/user/`;
5. instala a extensão GNOME em
   `~/.local/share/gnome-shell/extensions/widget-usage@local/`, incluindo
   `extension.js`, `presentation.js` e `metadata.json`;
6. instala `~/.local/bin/widget-usage-diagnose`,
   `~/.local/bin/widget-usage-configure-brave` e
   `~/.local/bin/widget-usage-install-browser-bridge`;
7. cria `~/.config/widget-usage/` com permissões privadas;
8. executa `systemctl --user daemon-reload` e
   `systemctl --user enable --now widget-usage.service`.

Quando o Flatpak é detectado, também cria somente os diretórios de integração
privados em `~/.var/app/com.brave.Browser/{config,data}/widget-usage/`; o host
só é copiado para `data/` depois da configuração do perfil.

O manifesto do host não é instalado até que o perfil dedicado seja configurado:
o instalador precisa escrever o caminho absoluto real do host e a origem real
da extensão. O Brave não descobre esse manifesto dentro do
`--user-data-dir` dedicado: ele usa o diretório padrão por canal
`~/.config/BraveSoftware/Brave-Browser[-Beta|-Nightly]/NativeMessagingHosts/`
(ou o equivalente sob `XDG_CONFIG_HOME`). O configurador instala somente o
manifesto nesse diretório de descoberta; a extensão continua dentro do perfil
isolado. Para `com.brave.Browser`, o diretório equivalente dentro da sandbox é
`~/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/NativeMessagingHosts/`;
o host e o socket de notificação também permanecem na área privada do
aplicativo. Nenhuma permissão Flatpak adicional ou `flatpak-spawn --host` é
necessária.

Habilite a extensão pelo aplicativo GNOME Extensions ou por:

```sh
gnome-extensions enable widget-usage@local
```

O serviço pode iniciar sem uma credencial e reportar `no-credentials`. Quando
o host nativo gravar uma credencial no GNOME Keyring, ele envia somente
`{"command":"credentials-updated"}` ao socket local `0600`; o serviço relê a
credencial e inicia uma consulta imediatamente, sem reinício manual. O
comando não inclui token ou outro dado de autenticação.

## Configurar o Brave dedicado

Depois da instalação, configure o executável Brave e crie o perfil isolado:

```sh
~/.local/bin/widget-usage-configure-brave
```

O comando procura um Brave nativo no `PATH` e, quando não encontra um,
detecta `com.brave.Browser` com `flatpak info`. Também é possível informar o
caminho absoluto do executável nativo e, opcionalmente, um diretório de perfil
dentro da área dedicada:

```sh
~/.local/bin/widget-usage-configure-brave \
  /usr/bin/brave-browser \
  "$HOME/.config/widget-usage/profiles/brave"
```

Para selecionar explicitamente o Flatpak:

```sh
~/.local/bin/widget-usage-configure-brave \
  "$(command -v flatpak)" \
  "$HOME/.var/app/com.brave.Browser/config/widget-usage/profiles/brave"
```

O arquivo criado é `~/.config/widget-usage/config.json`, com modo `0600`, e
contém somente os caminhos `browserExecutable` e `profileDirectory`. Depois de
gravar a configuração, o comando instala automaticamente, dentro do perfil,
`widget-usage-extension/`. O manifesto
`com.widget_usage.json` é instalado no diretório Native Messaging padrão do
canal Brave correspondente ao executável configurado. Ele contém o caminho
absoluto do host instalado e a origem real
`chrome-extension://ipjlpgdkmejeppkbnaijbhkljpdolodj/`; não há placeholders.
O perfil fica em `~/.config/widget-usage/profiles/` no Brave nativo ou em
`~/.var/app/com.brave.Browser/config/widget-usage/profiles/` no Flatpak; ele
pode conter cookies e dados de sessão gerenciados pelo Brave, mas o Widget Usage
não os lê, copia ou registra.
O configurador e o serviço recusam executáveis relativos, inexistentes,
não-executáveis, links simbólicos ou graváveis por grupo/outros. O caminho do
perfil deve ser absoluto e ser um diretório filho direto da área dedicada.

Se o Brave não estiver no `PATH`, passe seu caminho absoluto. O configurador
não imprime os argumentos recebidos nem conteúdo da configuração.

## Instalar a extensão Chromium/Brave no perfil

Abra o Brave pelo indicador ou selecione **Reauthenticate manually** no
indicador:

```sh
~/.local/bin/widget-usage-configure-brave
```

No Brave aberto com o `--user-data-dir` configurado:

1. abra `brave://extensions`;
2. habilite **Developer mode**;
3. selecione **Load unpacked**;
4. escolha
   `~/.config/widget-usage/profiles/brave/widget-usage-extension` (Brave
   nativo) ou
   `~/.var/app/com.brave.Browser/config/widget-usage/profiles/brave/widget-usage-extension`
   (Flatpak);
5. confirme que o ID mostrado é
   `ipjlpgdkmejeppkbnaijbhkljpdolodj`.

A extensão deve ser carregada somente nesse perfil dedicado. Se o manifesto ou
os arquivos da extensão forem alterados, execute novamente o configurador:
ele é o passo que copia os novos `manifest.json`, `background.js`, `content.js`
e `README.md` para o perfil dedicado. Em seguida, recarregue a extensão
manualmente. Reinicie o Brave depois de instalar ou atualizar o manifesto
Native Messaging para que o host seja descoberto; nenhuma interação do
navegador é automatizada pelo projeto.

## Reautenticar manualmente

Habilite a extensão GNOME e abra o indicador **Widget Usage**. Selecione
**Reauthenticate manually**. O serviço valida novamente a configuração e
solicita ao `systemd --user` uma unidade transitória do tipo `exec`, fora das
restrições de namespace do monitor, para executar o comando fixo
`https://chatgpt.com/` usando `--user-data-dir` no perfil dedicado. A extensão
aguarda uma janela Brave nova ou reutilizada e pede ao GNOME Shell que a ative,
inclusive em Wayland. A ação IPC aceita somente o comando fixo
`reauthenticate`; ela não recebe URL, credenciais ou argumentos de processo.
Chamadas concorrentes para o mesmo perfil são coalescidas por uma trava local
do kernel e por uma unidade transitória determinística; o serviço não encerra
processos ou janelas já existentes. Nenhuma permissão adicional do Flatpak é
concedida.

Conclua login, 2FA, CAPTCHA e demais verificações diretamente no Brave. Depois
que a página autenticada estiver aberta, clique no ícone **Widget Usage token
bridge** da barra de extensões. A extensão usa somente a sessão same-origin de
`chatgpt.com` para obter o `accessToken` em memória e o encaminha ao host.
Ela não lê nem armazena cookies, não envia dados a outras origens e não exibe o
token. O host salva diretamente no GNOME Keyring e envia apenas o comando
`credentials-updated` ao serviço.

O login concluído, por si só, não muda o widget: o clique explícito na ação é
intencional e não é automatizado. O título da ação da extensão informa estados
seguros: ponte não carregada na página, host Native Messaging não encontrado,
falha de armazenamento/transferência, falta de confirmação do refresh ou
transferência aceita. Esses estados nunca incluem tokens nem mensagens brutas
do navegador.

## Diagnóstico

```sh
~/.local/bin/widget-usage-diagnose
```

O comando não chama `secret-tool`, não acessa o Keyring e não imprime conteúdo
do cache ou respostas da API. Ele mostra somente:

- se a unidade de usuário está ativa;
- se o socket existe, é socket Unix, pertence ao usuário e está em modo `0600`;
- se o IPC respondeu;
- status normalizado, indicador de desatualização, horário válido da última
  atualização e se há dados normalizados.

O diagnóstico não lê `config.json`, o Keyring ou o conteúdo do perfil Brave, e
não consegue observar o estado em memória de uma extensão carregada no Brave.
Depois do login, use o título da ação **Widget Usage token bridge** para
distinguir: ponte não carregada na página, host Native Messaging não
encontrado ou falha de transferência. O login sem esse clique continua sendo
um estado esperado e não dispara transferência.

Um estado `no-credentials` é esperado antes da autenticação manual. O comando
retorna código diferente de zero se o serviço, socket ou IPC não estiver
disponível.

## Remover

```sh
./scripts/uninstall.sh
```

O desinstalador desabilita a unidade, remove serviço, extensão, diagnóstico,
configurador, cache, sockets locais, host Flatpak e os manifestos Native
Messaging instalados nos diretórios padrão do Brave, e recarrega a
configuração do `systemd --user`.
Ele não remove a credencial do GNOME Keyring nem o
`~/.config/widget-usage/config.json` ou o perfil Brave (inclusive o perfil
privado do Flatpak), pois o perfil pode conter a sessão do usuário. Remova-os
somente por ação explícita do usuário.

## Atualizar

Feche o Brave dedicado e execute novamente o instalador a partir da nova cópia
do projeto:

```sh
./scripts/install.sh
```

A atualização é idempotente: substitui os arquivos do aplicativo, a unidade e
a extensão GNOME, faz `daemon-reload` e reativa o serviço. Não lê nem substitui
o conteúdo do perfil Brave, a configuração local ou a credencial do Keyring.
Se `browser-extension/` ou o manifesto tiverem mudado, execute novamente
`~/.local/bin/widget-usage-configure-brave` para copiar os novos arquivos ao
perfil dedicado e recarregue a extensão manualmente. O instalador deve ser
executado como o usuário da sessão, nunca com `sudo`; o projeto não automatiza
interações com o navegador.

## Recuperação de falhas

Comece pelo diagnóstico, sem redirecionar sua saída para arquivos:

```sh
~/.local/bin/widget-usage-diagnose
```

- `service: inactive`: verifique a sessão `systemd --user` e execute
  `systemctl --user enable --now widget-usage.service` ou novamente o
  instalador. A unidade é vinculada a `graphical-session.target` e volta a
  iniciar no próximo login; não crie o socket manualmente.
- `socket: unavailable` ou `ipc: unavailable`: confirme que a unidade está
  ativa; não crie o socket manualmente. Reinstale para recriar os diretórios
  privados.
- `no-credentials`: configure o Brave dedicado e conclua a renovação
  manualmente.
- `expired`: use **Reauthenticate manually** e conclua login, 2FA, CAPTCHA e
  demais desafios somente no Brave.
- `browser-launcher-unavailable`, `browser-launch-timeout` ou a mensagem de
  janela não encontrada: confirme que `systemd --user` e a sessão gráfica estão
  ativos, que `com.brave.Browser` está instalado e que o perfil dedicado pode
  ser aberto manualmente. O aplicativo não considera a criação de um processo
  suficiente para declarar sucesso.
- `cached` ou `unavailable`: o último dado normalizado pode permanecer visível;
  aguarde o backoff ou use **Update now**. O serviço não deve ser colocado em
  loop por comandos externos.
- ponte não encontrada: confirme o ID
  `ipjlpgdkmejeppkbnaijbhkljpdolodj`, recarregue a extensão unpacked e
  reinicie o Brave para reler
  `NativeMessagingHosts/com.widget_usage.json`.
- login concluído sem mudança no widget: abra a página autenticada no perfil
  dedicado e clique explicitamente no ícone **Widget Usage token bridge**. Se o
  título disser que a ponte não está carregada, recarregue a extensão em
  `brave://extensions`; se disser que o host não foi encontrado, execute
  novamente `widget-usage-configure-brave` e reinicie o Brave; se disser que a
  transferência falhou, confira os dois itens e tente novamente; se disser que
  o serviço não confirmou o refresh, verifique se `widget-usage.service` está
  ativo e execute o diagnóstico. Não copie tokens, cookies ou mensagens de
  erro brutas.
- alterações no endpoint: o endpoint é interno e não oferece compatibilidade
  ou estabilidade garantida. Não contorne bloqueios nem amplie permissões;
  atualize o aplicativo somente após uma mudança revisada.

Não colete tokens, cookies, cabeçalhos `Authorization`, e-mails, IDs de conta,
respostas brutas, conteúdo do perfil ou saídas de rede para abrir um chamado.
O diagnóstico não lê Keyring, configuração, cache nem perfil Brave.

## Validação automatizada

Em um ambiente de desenvolvimento sem credenciais, execute:

```sh
python3 -m unittest discover -s tests -p 'test*.py'
node --test tests/test_service_policy.mjs tests/test_presentation.mjs
systemd-analyze verify systemd/widget-usage.service
```

Os testes de instalação usam `HOME`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` e
`XDG_STATE_HOME` temporários, simulam `systemctl`, `secret-tool`, Flatpak e
Brave e não fazem chamadas autenticadas. A validação estática das versões declara
compatibilidade com GNOME Shell 45, 46, 47 e 51; a compatibilidade visual e o
comportamento do painel ainda exigem GNOME real.

## Roteiro manual E2E sem registrar segredos

Execute somente em uma instalação de teste com GNOME Shell Wayland, Brave,
Secret Service disponível e uma conta já autenticada no perfil dedicado.
Não automatize login, 2FA ou CAPTCHA. Não grave screenshots, vídeo, terminal,
DevTools, tráfego de rede ou respostas de `/api/auth/session`.

1. Instale e configure o perfil dedicado; carregue a extensão Brave somente
   nesse perfil e habilite `widget-usage@local`.
2. Abra o indicador e confirme o estado inicial sem credencial.
3. Abra `https://chatgpt.com/` no perfil já autenticado e clique uma vez na
   ação da extensão. Confirme apenas visualmente que o indicador passa a
   mostrar limites normalizados. Nunca copie ou registre o token ou a resposta
   bruta.
4. Confirme limite, consumo/restante, horário de redefinição, locale e horário
   da última atualização no menu.
5. Confirme **Update now** e que uma indisponibilidade transitória preserva o
   último dado com indicação de desatualização/backoff, sem gerar tentativas
   agressivas.
6. Confirme **Reauthenticate manually**: o aplicativo deve abrir somente o
   perfil dedicado e `https://chatgpt.com/`, sem preencher campos.
7. Execute o diagnóstico sem salvar sua saída e confira somente permissões,
   socket, IPC e status normalizado.
8. Em uma janela de manutenção, remova o aplicativo e confirme que serviço,
   cache, socket, extensão e manifesto desaparecem, enquanto perfil,
   configuração e credencial continuam preservados.

Este roteiro não é executado automaticamente pelo projeto. Ele exige
GNOME/Brave/Secret Service e uma conta real; a aprovação manual deve registrar
somente sucesso/falha e observações não sensíveis.

## Limitações

- O endpoint de uso é interno e pode mudar sem aviso.
- O serviço preserva o último estado normalizado em cache restrito e usa
  backoff em falhas transitórias.
- `401` e `403` suspendem as consultas e expõem `expired`.
- Se a sessão de usuário não tiver um barramento `systemd --user`, a instalação
  não consegue habilitar a unidade; corrija a sessão e execute o instalador
  novamente.
- Se a configuração estiver ausente ou inválida, o indicador informa que a
  reautenticação não está disponível; execute o configurador novamente.
- A extensão do navegador manipula o token somente em memória durante o clique
  explícito de transferência; ela não o registra nem o persiste.
- Se a extensão não aparecer no perfil, confira o ID fixo e recarregue o
  diretório `widget-usage-extension`. Se a transferência falhar, reinicie o
  Brave para reler o manifesto em
  `~/.config/BraveSoftware/Brave-Browser[-Beta|-Nightly]/NativeMessagingHosts/`
  (ou no diretório equivalente privado do Flatpak); o host Flatpak usa
  `libsecret` diretamente porque `secret-tool` não faz parte do runtime. O
  comando de diagnóstico continua sem acessar o Keyring.

## Base da localização Native Messaging

O Chrome documenta que, no Linux, o manifesto específico do usuário fica em
`NativeMessagingHosts/` sob o diretório de dados do navegador. O Brave
configura `DIR_USER_NATIVE_MESSAGING` com `GetDefaultUserDataDirectory()` antes
da inicialização; por isso o Brave nativo mantém o diretório padrão por canal
mesmo quando recebe `--user-data-dir` para o perfil isolado. No Flatpak, esse
diretório padrão é o `XDG_CONFIG_HOME` privado de
`com.brave.Browser`, não o `~/.config` do host. O projeto instala o host no
mesmo armazenamento privado e mantém o processo, a extensão, o perfil e o
socket dentro do escopo permitido pela sandbox, sem ampliar
`allowed_origins`, usar `flatpak-spawn --host` ou conceder acesso ao host.

## Verificação do sandbox Flatpak

Na instalação testada (`flatpak` 1.18.4 e `com.brave.Browser` 1.100.59), a
sandbox expõe `XDG_CONFIG_HOME` como
`~/.var/app/com.brave.Browser/config`, além do armazenamento `config/` e
`data/` do próprio aplicativo. O runtime fornece Python 3, `libsecret` e a
permissão de sessão `org.freedesktop.secrets`, mas não fornece `secret-tool`.
`flatpak-spawn --host` falha porque o aplicativo não tem permissão para falar
com `org.freedesktop.Flatpak`; o projeto não concede essa permissão.

Por isso o host é copiado para o armazenamento privado do aplicativo, chama
`libsecret` diretamente e notifica o serviço pelo socket privado paralelo. O
socket GNOME continua em `$XDG_RUNTIME_DIR/widget-usage/`. Não é necessário
um `flatpak override`; o serviço apenas declara exceções condicionais de
escrita para seus dois diretórios de integração. O teste de sandbox usa
somente arquivos temporários e mensagens inválidas, sem login ou credenciais.

Referências:

- <https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging>
- <https://github.com/brave/brave-core/blob/master/app/brave_main_delegate.cc>
- <https://github.com/brave/brave-core/blob/master/chromium_src/chrome/common/chrome_paths_linux.cc>

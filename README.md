# Widget Usage

Primeira etapa vertical do monitor local de limites para GNOME Shell.

## Componentes

- `service/main.js`: serviço GJS, iniciado pelo systemd de usuário, que lê o
  token do GNOME Keyring via `secret-tool`, consulta o endpoint de uso, abre a
  reautenticação manual no Brave configurado e expõe somente estado normalizado
  por socket Unix.
- `service/browser_launcher.js`: valida a configuração local não sensível e
  solicita ao `systemd --user` uma unidade transitória por perfil para iniciar
  ou reutilizar somente `https://chatgpt.com/`, sem shell.
- `extension/`: extensão GNOME Shell que consome o IPC, oferece a ação de
  reautenticação manual e ativa a janela Brave nova ou reutilizada confirmada
  pelo Shell.
- `native-host/`: host Native Messaging estritamente validado, que recebe um
  token somente da origem autorizada, grava-o diretamente no Secret Service e
  notifica o serviço sem transportar o token no IPC.
- `browser-extension/`: extensão Chromium/Brave Manifest V3 limitada a
  `https://chatgpt.com/*`. Ela só consulta `/api/auth/session` após um clique
  explícito no perfil isolado e não lê nem armazena cookies.
- O manifesto Native Messaging é instalado no diretório padrão de descoberta
  do canal Brave, não no `--user-data-dir` isolado; somente a extensão e seus
  dados de instalação ficam no perfil dedicado. Para o Flatpak
  `com.brave.Browser`, esse diretório e o host ficam dentro do armazenamento
  privado da sandbox; o host usa `libsecret` do runtime e não faz
  `flatpak-spawn --host`.

Tokens, cookies, respostas brutas, identificadores de conta e e-mails não são
gravados no cache nem enviados à extensão GNOME ou a logs. O cache contém apenas
campos normalizados de uso e fica com modo 0600. O socket fica em
`$XDG_RUNTIME_DIR/widget-usage/` com modo 0600.

Login manual no Brave não transfere a sessão automaticamente. Com
`https://chatgpt.com/` aberto no perfil dedicado, clique explicitamente no
ícone **Widget Usage token bridge**. O título da ação informa, sem tokens nem
erros brutos, se a ponte não está carregada, se o host Native Messaging não foi
encontrado, se o armazenamento/transferência falhou ou se o serviço não
confirmou a atualização.

## Instalação local (Marcos 1–5)

```sh
./scripts/install.sh
```

O instalador não usa `sudo` nem privilégios administrativos. Ele instala a
unidade de usuário, o serviço e a extensão em diretórios do usuário, habilita
o serviço com `systemctl --user enable --now` e instala os comandos
`~/.local/bin/widget-usage-diagnose`,
`~/.local/bin/widget-usage-configure-brave` e
`~/.local/bin/widget-usage-install-browser-bridge`. Habilite
`widget-usage@local` em GNOME Extensions; habilitar a extensão pode exigir
recarregar a sessão do GNOME.

Para gerar o pacote instalável da extensão, incluindo o ícone simbólico:

```sh
./scripts/package-extension.sh
```

Configure o perfil antes de usar o botão de reautenticação:

```sh
~/.local/bin/widget-usage-configure-brave
```

Isso grava apenas caminhos em `~/.config/widget-usage/config.json`, mantém o
perfil dedicado em `~/.config/widget-usage/profiles/` (ou no armazenamento
privado de `com.brave.Browser` quando o único Brave é Flatpak) e instala a
ponte do Marco 3 no próprio perfil. O perfil pode conter cookies do Brave, mas
o serviço e a extensão não os acessam. O botão **Reauthenticate manually** abre
somente `https://chatgpt.com/` nesse perfil; login, 2FA e CAPTCHA permanecem
manuais.

Para diagnosticar a instalação sem ler ou imprimir tokens, cookies, cabeçalhos,
respostas brutas, e-mails ou IDs de conta:

```sh
~/.local/bin/widget-usage-diagnose
```

O diagnóstico informa apenas atividade do serviço, tipo/modo/dono do socket,
resultado do IPC e estado normalizado (`no-credentials`, `ok`, `cached`,
`expired` ou `unavailable`). O estado de credencial recém-armazenada é
notificado localmente pelo host nativo através do comando IPC
`credentials-updated`, sem transportar o token. O host nativo e a extensão de
navegador são instalados pelo Marco 3 no perfil dedicado.

Para remover os arquivos instalados e o cache:

```sh
./scripts/uninstall.sh
```

A remoção preserva deliberadamente a credencial no GNOME Keyring, a
configuração e o perfil Brave, incluindo a extensão carregada. O manifesto
Native Messaging gerado pelo aplicativo é removido. Consulte
`docs/installation.md` para limitações e recuperação.

## Validações automatizadas

```sh
node --check extension/extension.js
node --check browser-extension/background.js
node --check browser-extension/content.js
./scripts/package-extension.sh
python3 -m unittest discover -s tests -p 'test*.py'
node --test tests/test_service_policy.mjs tests/test_presentation.mjs
python3 -m py_compile native-host/widget-usage-host.py
sh -n scripts/install.sh scripts/uninstall.sh scripts/diagnose.sh \
  scripts/configure-brave.sh scripts/install-browser-bridge.sh
systemd-analyze verify systemd/widget-usage.service
```

O endpoint é interno e pode mudar sem aviso. Falhas transitórias mantêm o
último cache e usam backoff; respostas 401/403 entram em estado de sessão
expirada e aguardam reautenticação manual.

## Atualizar, remover e recuperar

Para atualizar uma instalação, feche o Brave dedicado, mantenha a extensão
GNOME habilitada e execute novamente `./scripts/install.sh` a partir da nova
versão. A instalação substitui somente os arquivos do aplicativo e recarrega a
unidade de usuário; não acessa nem substitui o perfil Brave, a configuração ou
o Keyring. Se os arquivos da `browser-extension/` tiverem mudado, execute
novamente `~/.local/bin/widget-usage-configure-brave`: ele copia a nova ponte
para o perfil dedicado. Depois recarregue a extensão manualmente no Brave;
nenhuma interação do navegador é automatizada.

`./scripts/uninstall.sh` desabilita a unidade, remove os arquivos instalados,
cache, socket, extensão GNOME e manifesto Native Messaging. Ele preserva
deliberadamente `~/.config/widget-usage/config.json`, o perfil Brave e a
credencial do GNOME Keyring. Remova esses itens somente por ação explícita,
depois de confirmar que a sessão do perfil não é mais necessária.

Para recuperação, execute o diagnóstico sem redirecionar sua saída para
arquivos compartilhados. Se a unidade estiver inativa, execute novamente o
instalador. Se a configuração estiver inválida, execute o configurador. Se a
ponte não for encontrada, recarregue a extensão no perfil dedicado e reinicie o
Brave para reler o manifesto. Se o estado for `expired`, use somente o botão
de reautenticação e conclua os desafios manualmente. Nunca copie tokens,
cookies, cabeçalhos, e-mails, IDs de conta ou respostas brutas para um
relatório.

## Roteiro manual E2E (sem registrar segredos)

Este roteiro requer uma sessão GNOME Wayland, Brave e uma conta já autenticada.
Não execute login automatizado, não use 2FA/CAPTCHA automatizados e não salve
capturas de tela, gravações, saída de terminal ou respostas de rede que possam
conter segredos.

1. Em uma instalação de teste, execute `./scripts/install.sh`, configure o
   perfil dedicado e carregue a extensão Brave somente nesse perfil.
2. Habilite `widget-usage@local`, abra o indicador e confirme que o estado
   inicial é `Authentication required` ou `No usage limits available`.
3. Com a conta já autenticada no perfil dedicado, abra `https://chatgpt.com/`
   e clique uma vez no ícone **Widget Usage token bridge**. Não inspecione,
   copie ou registre o token nem a resposta de `/api/auth/session`.
4. Confirme visualmente que o indicador muda para um estado atualizado e que
   mostra apenas limites, consumo/restante, redefinição e horário local.
5. Se possível, provoque uma falha transitória sem alterar credenciais e
   confirme que o último dado fica marcado como desatualizado e que novas
   tentativas não são agressivas.
6. Confirme a ação **Update now** e o retorno ao estado atualizado.
 7. Confirme a ação **Reauthenticate manually**: ela deve fazer o Brave
    dedicado aparecer ou reutilizar sua janela existente e ficar ativo em
    `https://chatgpt.com/`; não deve preencher campos nem iniciar desafios. O
    serviço só confirma a execução do launcher e a extensão só mostra sucesso
    depois que uma janela Brave é encontrada e ativada pelo GNOME Shell.
8. Execute `~/.local/bin/widget-usage-diagnose` e verifique somente atividade,
   permissões, IPC e estado normalizado. Não registre a saída em arquivo.
9. Em uma janela de manutenção, execute `./scripts/uninstall.sh`; confirme que
   o serviço, extensão, cache, socket e manifesto foram removidos, enquanto a
   configuração, o perfil e a credencial continuam preservados.

O roteiro não foi executado automaticamente neste ambiente: os passos 2–9
dependem de GNOME Shell, Brave, Secret Service e uma conta real autenticada.

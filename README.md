# Widget Usage

Indicador local para acompanhar os limites de uso do **ChatGPT e Codex** no
painel do GNOME Shell. O serviço consulta os limites para uma única conta e o
indicador mostra o estado, o último horário de atualização e os dados de uso
normalizados.

> [!IMPORTANT]
> **Escopo da v1:** o Widget Usage oferece suporte exclusivamente aos limites
> de uso do ChatGPT e Codex. Não é um cliente de chat, não gerencia a conta e
> não integra outros serviços ou provedores.

> [!IMPORTANT]
> **Privacidade e execução local:** o Widget Usage é totalmente local
> (*self-hosted*). Não há servidor do projeto, conta de produto, telemetria ou
> envio de dados de uso e credenciais para terceiros. A única comunicação
> externa é a consulta direta do seu computador a `chatgpt.com` para obter os
> limites.

> As credenciais permanecem no GNOME Keyring da sua própria máquina. Para
> exibir o indicador durante indisponibilidades, o aplicativo mantém somente um
> cache local, restrito e normalizado dos limites; ele não grava tokens,
> cookies, e-mails, IDs de conta nem respostas brutas.

## Licença

Este projeto é distribuído sob a licença MIT. Consulte [`LICENSE`](LICENSE).

O projeto é composto por:

- uma extensão do GNOME Shell e um serviço local iniciado por `systemd --user`;
- uma extensão Chromium/Brave e um host Native Messaging para renovar a sessão
  manualmente;
- cache local restrito e comunicação por socket Unix.

## Requisitos

- Linux com sessão GNOME, preferencialmente Wayland, e `systemd --user`;
- GNOME Shell 45, 46, 47 ou 51;
- `git`, `systemctl`, `systemd-run`, `gjs`, `secret-tool` e `python3`;
- Brave instalado nativamente, ou o Flatpak `com.brave.Browser`;
- `flatpak` somente quando o Brave Flatpak for usado;
- GNOME Keyring/Secret Service funcionando.

O Brave nativo deve ser executável como `brave`, `brave-browser`,
`brave-browser-beta`, `brave-browser-nightly` ou `brave-browser-stable`. Uma
conta já existente será autenticada manualmente no perfil dedicado durante a
configuração.

## Instalação

Execute os comandos como o usuário da sessão GNOME, sem `sudo`:

```sh
git clone https://github.com/RafaelSotero-dev/widget-usage.git
cd widget-usage
./scripts/install.sh
```

O instalador instala o serviço, a extensão do GNOME e os comandos auxiliares
no diretório do usuário. Em seguida, habilite a extensão:

```sh
gnome-extensions enable widget-usage@local
```

Também é possível habilitá-la pelo aplicativo **Extensões**. Dependendo da
sessão, pode ser necessário recarregar o GNOME Shell.

Configure o Brave e o perfil isolado:

```sh
~/.local/bin/widget-usage-configure-brave
```

Se o Brave não estiver no `PATH`, passe seu caminho absoluto. O suporte ao
Flatpak e as opções de perfil estão descritos em
[`docs/installation.md`](docs/installation.md).

## Primeiro uso

1. No indicador **Widget Usage**, selecione **Reauthenticate manually** para
   abrir o Brave no perfil dedicado.
2. Nesse perfil, abra `brave://extensions`, habilite **Developer mode** e use
   **Load unpacked** para carregar a pasta `widget-usage-extension` criada pelo
   configurador. No Brave nativo, ela fica em
   `~/.config/widget-usage/profiles/brave/widget-usage-extension`; no Flatpak,
   em `~/.var/app/com.brave.Browser/config/widget-usage/profiles/brave/widget-usage-extension`.
   O ID esperado é `ipjlpgdkmejeppkbnaijbhkljpdolodj`.
3. Abra `https://chatgpt.com/` no perfil dedicado e conclua o login, 2FA,
   CAPTCHA e outras verificações manualmente.
4. Clique explicitamente no ícone **Widget Usage token bridge** na barra de
   extensões. O login, por si só, não transfere a sessão.
5. Volte ao indicador e confirme os limites. Use **Update now** para solicitar
   uma atualização manual.

Antes da primeira transferência, é normal o indicador mostrar que não há
credenciais ou limites disponíveis. O diagnóstico seguro pode ser executado
com:

```sh
~/.local/bin/widget-usage-diagnose
```

Para atualização, remoção, configuração do Flatpak e recuperação de falhas,
consulte [`docs/installation.md`](docs/installation.md).

## Segurança e privacidade

- O Widget Usage não possui backend nem coleta telemetria: dados de uso e
  credenciais não são enviados ao projeto ou a terceiros.
- O token é transferido somente após o clique explícito na extensão do Brave e
  é armazenado exclusivamente no GNOME Keyring/libsecret.
- O cache de limites é local, possui permissões restritas e contém apenas os
  campos normalizados necessários para o indicador; não contém credenciais ou
  respostas brutas.
- Tokens, cookies, cabeçalhos de autorização, e-mails, IDs de conta e
  respostas brutas não são gravados em logs, configuração ou cache.
- A extensão não lê nem armazena cookies; o perfil dedicado do Brave pode
  conter cookies e dados de sessão que o Widget Usage não acessa.
- A extensão do navegador deve ser carregada somente no perfil dedicado e é
  limitada a `https://chatgpt.com/`.
- O projeto não automatiza login, 2FA, CAPTCHA ou outros desafios de
  segurança. Não copie segredos para relatórios, capturas de tela ou issues.

## Limitações

O projeto usa o endpoint interno
`GET https://chatgpt.com/backend-api/wham/usage` com um token de acesso. Esse
endpoint não é uma API pública, pode mudar ou deixar de funcionar sem aviso e
não tem compatibilidade garantida.

Falhas transitórias preservam o último dado normalizado e usam backoff.
Respostas `401` e `403` são tratadas como sessão expirada; o polling é
interrompido até uma nova reautenticação manual. Não tente contornar bloqueios
do serviço ou ampliar permissões do navegador. Em condições normais, o polling
ocorre a cada 2 minutos.

## Remover

```sh
./scripts/uninstall.sh
```

A remoção desabilita o serviço e remove os arquivos do aplicativo, mas
preserva deliberadamente a credencial do Keyring, a configuração e o perfil
do Brave. Consulte a documentação antes de remover esses dados manualmente.

<div align="center">

<img src="assets/icons/icon128.png" width="128" alt="Social Media Downloader Ícone">

# Social Media Downloader (SMD)

**Uma extensão modular e de alta fidelidade para o Google Chrome, desenvolvida para descobrir, resolver, multiplexar e empacotar mídias em resolução máxima original do Instagram, Facebook e Reddit sem perda de qualidade.**

<p align="center">
  <a href="README.md"><b>English</b></a> •
  <a href="README_pt-BR.md"><b>Português (Brasil)</b></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Vers%C3%A3o-1.3.0-10b981?style=for-the-badge" alt="Versão 1.3.0">
  <img src="https://img.shields.io/badge/Manifest-V3-3b82f6?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Chrome Manifest V3">
  <img src="https://img.shields.io/badge/Runtime-Bun-f472b6?style=for-the-badge&logo=bun&logoColor=white" alt="Runtime Bun">
  <img src="https://img.shields.io/badge/Licen%C3%A7a-MIT-6366f1?style=for-the-badge" alt="Licença MIT">
</p>

</div>

---

## Prévia da Interface (Darkroom Studio)

Desenvolvida com sistema de design tokens compartilhado (`src/core/ui/tokens.css`) e temas de destaque calibrados por plataforma (**Instagram**, **Facebook** e **Reddit**), com suporte aos modos **Escuro** e **Claro**, Popup expansível (**4 colunas padrão** / **5 colunas expandido**) e **modal in-page em Shadow DOM**.

### Popup — Temas por Plataforma (Modo Escuro e Visão Expandida)
<p align="center">
  <img src="docs/assets/screenshots/popup-themes-dark.png" alt="Popup do Social Media Downloader em Modo Escuro no Instagram, Facebook e Reddit expandido" width="100%">
</p>

### Popup — Modo Claro e Estado Inativo
<p align="center">
  <img src="docs/assets/screenshots/popup-themes-light.png" alt="Popup do Social Media Downloader em Modo Claro e Estado Inativo" width="760">
</p>

### Modal In-Page (Instagram Escuro & Reddit Claro)
| Instagram (Modo Escuro) | Reddit (Modo Claro) |
| :---: | :---: |
| <img src="docs/assets/screenshots/overlay-instagram-dark.png" alt="Modal in-page no Instagram em Modo Escuro"> | <img src="docs/assets/screenshots/overlay-reddit-light.png" alt="Modal in-page no Reddit em Modo Claro"> |

---

## Principais Recursos & Arquitetura

- **Separação Estrita Core / Plugins**:
  - Plugins independentes de primeira classe para **Instagram**, **Facebook** e **Reddit**.
  - O Core genérico gerencia downloads, filas, empacotamento ZIP, sanitização de nomes de arquivos, infraestrutura de temas e interface unificada.
  - Zero vazamento entre plugins e sem condicionais de plataforma na infraestrutura genérica.

- **Interface Darkroom Studio e Temas por Plataforma**:
  - Tokens compartilhados + paletas de destaque de cada plugin (`InstagramTheme`, `FacebookTheme`, `RedditTheme`) com alternância persistente entre Modo Escuro e Claro.
  - Popup confortável em 4 colunas por padrão (`560×600px`) com expansão em um clique (`780×600px`, 5 colunas), abertura direta do modal em tela cheia e botão flutuante exibido apenas em postagens individuais.

- **Extração em Resolução Máxima Original de CDN**:
  - **Instagram**: Extração de perfis via GraphQL com flags Relay alinhadas, preservação de carrosséis com múltiplos slides, Reels, Stories, Destaques e avatares sem compressão.
  - **Facebook**: Navegação in-page pelas abas de fotos com paginação progressiva, coleta DOM/JSON e remoção de parâmetros de corte de CDN preservando URLs assinadas.
  - **Reddit**: Descoberta multi-origem via API JSON pública, imagens de alta resolução, galerias, resolução de vídeos RedGifs e desduplicação de crossposts priorizando os de maior pontuação.

- **Multiplexação Paralela de Áudio/Vídeo DASH no Navegador**:
  - Vídeos DASH do Reddit com faixas de áudio e vídeo separadas são sondados em duas ondas de `HEAD`, baixados em paralelo e multiplexados diretamente no navegador (`RedditVideoMuxer`), reutilizando o buffer de vídeo nos fallbacks de áudio.
  - Gera arquivos `.mp4` completos e sincronizados com zero dependência de servidores externos.

- **Empacotamento ZIP OPFS de Alta Velocidade, Divisão Multi-Parte e Download em Pastas**:
  - Baixe mídias individualmente em pastas organizadas (`Downloads/SMD/...`) ou empacote lotes em arquivos `.ZIP`.
  - Transporte binário zero-copy via `MessagePort` (chunks Transferable de `2 MiB` com fallback transparente em Base64 de `512 KiB`), escrita única por entrada (`OFFSCREEN_ADD_SINGLE_ENTRY`), coalescing de `ReadableStream`, Central Directory + EOCD em 1 escrita OPFS, CRC-32 slicing-by-4, pré-download paralelo de respostas `<= 8 MiB` sob semáforo de `24 MiB` e deduplicação concorrente.
  - **Divisão Automática em Múltiplos ZIPs**: Seleções acima de 1 GiB são divididas automaticamente em `_part1.zip`, `_part2.zip`, … liberando o espaço OPFS a cada parte concluída.
  - **Compatibilidade com Gerenciadores Externos (ex.: IDM)**: Disparo de `blob:` via `<a download>` no documento offscreen rastreado por `chrome.downloads.onCreated` (com fallback automático para `chrome.downloads.download`), garantindo que o nome real do arquivo seja preservado antes do `onDeterminingFilename`.

- **Segurança e Isolamento de Subframes**:
  - Content scripts e bridges de main-world bloqueiam execução em subframes (`window === window.top`), evitando interferência de iframes internos ou proxies.
  - Sanitização de arquivos remove caracteres proibidos do sistema operacional, nomes DOS reservados, tokens zero-width e caracteres de sobrescrita de direção RTL.

- **Internacionalização Completa (22 Idiomas)**:
  - Paridade de 100% de chaves e placeholders no sistema nativo de i18n do Chrome para 22 idiomas globais.

---

## Plugins de Plataformas Suportadas

| Plataforma | Recursos e Tipos de Mídia | Estratégia de Extração | Guia de Arquitetura |
| :--- | :--- | :--- | :--- |
| **Instagram** | Posts, Carrosséis, Reels, Stories, Destaques, Avatares | GraphQL + Un-crop de CDN | [Arquitetura Instagram](docs/platforms/instagram/ARCHITECTURE.md) |
| **Facebook** | Álbuns de Fotos, Uploads, Fotos Marcadas, Linha do Tempo, Avatares | Navegação in-page + Coleta DOM/JSON | [Arquitetura Facebook](docs/platforms/facebook/ARCHITECTURE.md) |
| **Reddit** | Imagens, Galerias de Múltiplas Fotos, Vídeos DASH (com Áudio), RedGifs | API JSON Pública + Muxer MP4 no Navegador | [Arquitetura Reddit](docs/platforms/reddit/ARCHITECTURE.md) |

---

## Adicionando uma Nova Plataforma

Novas plataformas se integram ao mesmo Core — sem alterar a infraestrutura de download, filas, ZIP ou UI.

1. Crie `src/plugins/<plataforma>/` implementando o contrato de plugin da plataforma.
2. Registre o plugin de forma determinística no registro de plugins.
3. Adicione fixtures compactas extraídas em `tests/fixtures/extracted/<plataforma>/` (e um HAR de origem sanitizado em `tests/fixtures/har/<plataforma>/` quando for necessária evidência do formato de rede), além dos testes de contrato em `tests/contracts/`.
4. Adicione a documentação em `docs/platforms/<plataforma>/` e as strings localizadas em `_locales/`.
5. Declare apenas as host permissions que a plataforma precisa, com finalidade documentada.

Veja o [guia do sistema de plugins](docs/architecture/plugin-system.md).

Veja o [CHANGELOG.md](CHANGELOG.md) para o histórico de releases.

---

## Estrutura de Pastas de Download

Downloads individuais vão para a pasta de downloads do navegador sob a raiz `SMD`; entradas de arquivo ZIP omitem o prefixo `SMD/`. O layout exato vem do módulo de nomenclatura de cada plugin:

```text
Downloads/
└── SMD/
    ├── Instagram/
    │   └── @usuario/
    │       ├── posts/                                  # posts e reels (nomes autênticos de CDN, ex.: 714823214_..._n.jpg)
    │       ├── stories/                                # story_{postId}.jpg
    │       ├── highlights/{Titulo_Do_Destaque}/        # highlight_{postId}.jpg
    │       └── profile_pic/                            # {usuario}_profile_pic.jpg
    ├── Facebook/
    │   └── {Nome_Do_Perfil}/                           # pasta plana; nomes autênticos de CDN ou {photoId}.jpg
    └── Reddit/
        └── u_{autor}/r_{subreddit}/
            └── r_{subreddit}_u_{autor}_{postId}_{mediaId}.mp4
```

Ou em arquivo(s) `.ZIP` com timestamp (divididos automaticamente em `_part1.zip`, `_part2.zip`, … ao exceder 1 GiB):
```text
Downloads/
├── instagram-@usuario-2026-12-03_15-30-00.zip
│   (ou multi-parte: instagram-@usuario-2026-12-03_15-30-00_part1.zip, _part2.zip, ...)
```

---

## Como Instalar e Usar

1. **Baixe a release ou clone o repositório**:
   - Baixe e descompacte o pacote mais recente em [GitHub Releases](https://github.com/th3sull1van/social-media-downloader/releases), **ou** clone o repositório:
   ```bash
   git clone https://github.com/th3sull1van/social-media-downloader.git
   ```
2. **Abra a Página de Extensões do Chrome**:
   - Acesse `chrome://extensions/` no Google Chrome.
3. **Ative o Modo do Desenvolvedor**:
   - Ative a chave **Modo do desenvolvedor** no canto superior direito.
4. **Carregue a Extensão**:
   - Clique em **Carregar sem compactação** e selecione a pasta extraída (ou a pasta raiz deste repositório).
5. **Comece a Baixar**:
   - Acesse qualquer perfil ou publicação no Instagram, Facebook ou Reddit e clique no ícone da extensão ou use os controles sobrepostos na página!

---

## Suíte de Testes e Validação Automatizada

O repositório conta com validação estrita e testes automatizados:

```bash
# Instalar dependências
bun install

# Executar gate de validação local rápido (fixtures compactas + inventário HAR público + testes + regras)
bun run validate:local

# Executar gate de validação de CI
bun run validate

# Executar evidência HAR bruta explicitamente quando houver capturas locais
bun run validate:raw

# Executar validações individuais
bun test
bun run typecheck
bun run check:manifest
bun run check:dependencies
bun run check:i18n
bun run check:har
bun run check:fixtures

# Runner opcional de testes isolados em processos paralelos
bun run test:parallel -- --jobs=4
```

---

## Privacidade & Segurança

- **Nenhuma coleta de dados**: varredura, resolução e empacotamento acontecem inteiramente no seu navegador — sem analytics, telemetria ou servidores externos.
- **Permissões mínimas**: cada host permission sustenta uma funcionalidade documentada (veja o [guia de permissões](docs/architecture/permissions.md)).
- **Sem registro de credenciais**: os logs nunca incluem cookies, tokens ou identificadores de sessão.

---

## Licença

MIT © [th3sull1van](https://github.com/th3sull1van)

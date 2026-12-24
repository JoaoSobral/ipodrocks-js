# Settings — AI provider

Choose the AI model behind Savant playlists and Rocksy. Nothing else in iPodRocks needs one.

## Providers

| Provider | Needs | Notes |
|---|---|---|
| **OpenRouter** | [API key](https://openrouter.ai/keys) | One key for many companies' models. The default. |
| **Anthropic** | [API key](https://platform.claude.com/keys/api-keys) | Claude models, directly from Anthropic. |
| **OpenAI** | [API key](https://platform.openai.com/api-keys) | OpenAI models, directly from OpenAI. |
| **Hugging Face** | [Access token](https://huggingface.co/settings/tokens) | Open models hosted through Inference Providers. The token must be allowed to call them. |
| **Ollama** | Nothing | Runs [Ollama](https://ollama.com/download) models on your own computer, or another one on your network. |
| **Custom** | A URL, sometimes a key | Any OpenAI-compatible server: LM Studio, llama.cpp, vLLM and others. |

## Fields

- **API URL** — Ollama and Custom only. Ollama's is filled in (`http://localhost:11434`). A Custom URL usually ends in `/v1`, for example `http://localhost:1234/v1`.
- **API Key** — Optional for Ollama and Custom.
- **Model** — Type a model ID, or click **Load models** and choose one. Models marked **no tools** work for Savant but not for Rocksy.
- **Context size** — Ollama only: how much the model can read at once, in tokens. The default is 40960.
- **Test Connection** — Tries what is in the form, before you save.

## How to work with it

1. Open Settings and choose a **Provider**.
2. Paste the key, or check the URL for Ollama and Custom.
3. Click **Load models** and choose one.
4. Click **Test Connection**, then **Save**. Savant and Rocksy use it straight away.

Each provider remembers its own key and model, so you can switch back at any time. Save stores the provider that is selected. To turn AI off, choose a provider that needs a key, clear the key and save.

## Using Ollama

1. Install Ollama and download a model that supports tools, for example `ollama pull qwen3:8b`.
2. Choose **Ollama** in Settings, click **Load models** and pick it.

- Rocksy's instructions take about 25,000 tokens, so keep the context size at 32768 or more. A larger context uses more memory.
- The first answer is slow while the model loads. iPodRocks waits up to about five minutes.
- Small models make more mistakes with Rocksy's tools. Savant asks less of them.
- **iPodRocks in Docker:** `localhost` is the container itself. Use the address of the computer running Ollama, such as `http://192.168.1.20:11434`, and set `OLLAMA_HOST=0.0.0.0` for Ollama so it accepts connections from the network.
- **iPodRocks in a browser:** the server calls the AI provider, not your browser, so `localhost` means the server.

## Privacy

- A hosted provider receives your messages and the library details needed to answer them. With Ollama, they go only to the computer in the API URL.
- Keys are stored on the machine running iPodRocks, and each is sent only to its own provider. If you point the API URL at another server, you are asked for the key again.
- On a shared web server, only the owner can see or change these settings.

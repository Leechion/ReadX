"""Realtime provider selection. An explicit provider never falls back to another."""
from . import live_gemini, live_openai, live_openai_realtime, live_openrouter, live_qwen


def create_backend(env, *, provider=None, video=False):
    name = provider if provider is not None else env.get("OPENSKYDIVE_LIVE_BACKEND", "gemini")
    if name == "gemini":
        return live_gemini.GeminiLive(env)
    if name == "qwen":
        return live_qwen.QwenLive(env)
    if name == "openai":
        return live_openai_realtime.OpenAIRealtime(env)
    if name == "openrouter":
        return live_openrouter.OpenRouterRealtime(env)
    if name == "gpt-live":
        return live_openai.GPTLive(env, video=video)
    if name == "asr-chat":
        from . import live_asr_chat  # needs httpx, which the other voices do without

        return live_asr_chat.AsrChatLive(env)
    raise ValueError("Unknown live voice provider")

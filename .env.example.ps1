# Manju Workbench environment template.
# Copy this file to `.env.ps1` and edit values for your machine; scripts\start.ps1
# dot-sources `.env.ps1` when present.  `.env.ps1` is git-ignored.
#
# All values below are optional examples; the defaults work for a local
# single-user install with ComfyUI on http://127.0.0.1:8188 and ffmpeg on PATH.

# --- ffmpeg / ffprobe (finish stage; GPL build with libass for hard subtitles)
$env:FFMPEG = 'ffmpeg'
$env:FFPROBE = 'ffprobe'

# --- ComfyUI endpoint + models root (for model-index refresh)
$env:COMFY_URL = 'http://127.0.0.1:8188'
# $env:MANJU_COMFY_ROOT = 'C:\path\to\ComfyUI'   # or COMFY_ROOT; points at the dir containing models/
# $env:COMFY_ROOT = 'C:\path\to\ComfyUI'

# --- optional Tela toolchain (leave unset to disable tela checks)
# $env:TELA_SERVE_URL = 'http://127.0.0.1:8765'
# $env:TELA_EXE = 'C:\path\to\tela.exe'

# --- optional knowledge roots
# $env:MANJU_DSH_SKILLS_DIR = "$HOME\.dsh\skills"
# $env:MANJU_REF_ROOT = 'C:\path\to\references'

# --- ComfyUI idle VRAM free (default on; uncomment to change interval / disable)
# $env:COMFY_IDLE_FREE = '1'            # 0/false/off/no = disable
# $env:COMFY_IDLE_FREE_GRACE = '60'     # seconds idle before the first POST /free
# $env:COMFY_IDLE_FREE_INTERVAL = '300' # repeat interval while idle (seconds)

# --- server bind (defaults: 127.0.0.1:8780)
# $env:MANJU_HOST = '127.0.0.1'
# $env:MANJU_PORT = '8780'

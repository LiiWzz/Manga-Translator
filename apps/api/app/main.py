"""Manga Translator local-only POC v0.2."""
from __future__ import annotations

import io
import logging
import os

import httpx
from fastapi import FastAPI, File, HTTPException, UploadFile, Request, Depends, Form
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import BaseModel
from fastapi.responses import JSONResponse

from .bubble_renderer import TextRegion, overlay_data_url, render_translations
from .ocr_grouping import extract_grouped_regions, analyze_regions, diagnostic_packet
from .oauth_routes import router as oauth_router
from .provider_adapter import translate_chatgpt
from .local_security import require_extension, require_extension_identity
from .provider_config import provider_name

app = FastAPI(title="Manga Translator POC v0.3")
logger = logging.getLogger(__name__)
app.include_router(oauth_router)
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_PIXELS = 24_000_000


class Region(BaseModel):
    bbox: list[int]
    source_text: str
    translated_text: str
    confidence: float


class TranslateResponse(BaseModel):
    image_width: int
    image_height: int
    regions: list[Region]
    provider: str


class RenderResponse(TranslateResponse):
    overlay_data_url: str
    applied_regions: int
    skipped: list[dict]
    render_mode: str = "safe-flat-block-overlay"
    diagnostics: dict | None = None


def extract_regions(image: Image.Image):
    return [(list(r.bbox), r.source_text, r.confidence) for r in extract_grouped_regions(image)]


async def translate_texts(texts: list[str], context: str = "") -> list[str]:
    provider = provider_name()
    if provider == "chatgpt_oauth":
        return await translate_chatgpt(texts, context=context) if context else await translate_chatgpt(texts)
    if provider == "mock":
        return ["[TH DEMO] " + text for text in texts]
    if provider != "openai":
        raise HTTPException(status_code=500, detail="Unknown translator provider")
    key = os.getenv("OPENAI_API_KEY")
    if not key:
        raise HTTPException(status_code=503, detail="OPENAI_API_KEY not configured")
    if not texts:
        return []
    import json
    prompt = ("Translate each English manga dialogue into fluent, concise, natural Thai, "
              "preserving speaker names and line order. Return a JSON object with a "
              "translations array of Thai strings only, one item per input. Input:\n"
              + json.dumps(texts, ensure_ascii=False))
    try:
        async with httpx.AsyncClient(timeout=40) as client:
            response = await client.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": "Bearer "+key},
                json={"model": os.getenv("OPENAI_MODEL", "gpt-4o-mini"), "temperature": 0,
                      "response_format": {"type": "json_object"},
                      "messages": [{"role": "system", "content": "Return strictly JSON with translations array."},
                                   {"role": "user", "content": prompt}]},
            )
            response.raise_for_status()
            values = json.loads(response.json()["choices"][0]["message"]["content"])["translations"]
            if not isinstance(values,list) or len(values)!=len(texts) or not all(isinstance(v,str) for v in values):
                raise ValueError("Translation response has wrong shape")
            return values
    except (httpx.HTTPError,ValueError,KeyError,TypeError) as exc:
        raise HTTPException(status_code=502,detail="Translation provider failed") from exc


async def _decode_image(file: UploadFile) -> Image.Image:
    if file.content_type not in {"image/png","image/jpeg","image/webp"}:
        raise HTTPException(status_code=415,detail="Unsupported MIME type")
    raw = await file.read(MAX_IMAGE_BYTES+1)
    if len(raw)>MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413,detail="Image exceeds size limit")
    try:
        with Image.open(io.BytesIO(raw)) as source:
            if source.width*source.height>MAX_PIXELS:
                raise HTTPException(status_code=413,detail="Image exceeds pixel limit")
            if source.format not in {"PNG","JPEG","WEBP"}:
                raise HTTPException(status_code=415,detail="Unsupported image format")
            return ImageOps.exif_transpose(source).convert("RGB")
    except (UnidentifiedImageError,OSError,Image.DecompressionBombError) as exc:
        raise HTTPException(status_code=400,detail="Invalid image") from exc


async def _process(file: UploadFile, debug: bool = False):
    image = await _decode_image(file)
    try:
        analysis = analyze_regions(image) if debug else None
        source = ([(list(r.bbox), r.source_text, r.confidence) for r in analysis.groups]
                  if analysis is not None else extract_regions(image))
    except Exception as exc:
        raise HTTPException(status_code=503,detail="OCR unavailable") from exc
    translated = await translate_texts([txt for _,txt,_ in source])
    regions = [Region(bbox=box,source_text=txt,translated_text=translation,confidence=confidence)
               for (box,txt,confidence),translation in zip(source,translated)]
    return image,source,translated,regions,analysis


@app.get("/health")
def health():
    return {"status":"ok","provider":provider_name()}


@app.post("/api/v1/translate",response_model=TranslateResponse)
async def translate(file: UploadFile = File(...), gate=Depends(require_extension)):
    image,_,_,regions,_ = await _process(file)
    return TranslateResponse(image_width=image.width,image_height=image.height,regions=regions,
                             provider=provider_name())


@app.post("/api/v1/translate-rendered",response_model=RenderResponse)
async def translate_rendered(file: UploadFile = File(...), debug: bool = False, gate=Depends(require_extension)):
    image,source,translations,regions,analysis = await _process(file, debug=debug)
    try:
        overlay,applied,skipped = render_translations(
            image,[TextRegion(tuple(box),txt,confidence) for box,txt,confidence in source],translations)
    except RuntimeError as exc:
        raise HTTPException(status_code=503,detail=str(exc)) from exc
    diagnostic = diagnostic_packet(analysis) if analysis is not None else None
    if diagnostic is not None:
        diagnostic["skipped"] = skipped
    return RenderResponse(image_width=image.width,image_height=image.height,regions=regions,
                          provider=provider_name(),
                          overlay_data_url=overlay_data_url(overlay),
                          applied_regions=applied,skipped=skipped,diagnostics=diagnostic)


@app.get("/api/v1/reader/profile")
def reader_profile(gate=Depends(require_extension_identity)):
    from .reader_vision import cache_profile
    # "glossary" tells the extension that this gateway applies per-story terms.
    return JSONResponse({"fingerprint": cache_profile(), "glossary": True}, headers={"Cache-Control": "no-store"})


@app.post("/api/v1/reader/translate")
async def reader_translate(file: UploadFile = File(...), context: str = Form(""),
                           profile: str = Form(""), glossary: str = Form("", max_length=20000),
                           gate=Depends(require_extension)):
    """Vision-first reading. No synthetic boxes or edits to the original image."""
    if len(context) > 1500:
        raise HTTPException(status_code=422, detail="Context exceeds 1500 characters")
    from .reader_vision import translate_image, cache_profile, parse_glossary
    try:
        terms = parse_glossary(glossary)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Glossary is invalid") from exc
    image = await _decode_image(file)
    from .siwc import AuthError
    fingerprint = cache_profile()
    from .reader_vision import translation_model
    from .siwc import auth
    selection_version = auth.model_selection_version()
    model = translation_model()
    if profile and profile != fingerprint:
        raise HTTPException(status_code=409, detail="Reader settings changed; scan again")
    try:
        dialogue = await translate_image(image, context, terms)
    except AuthError as exc:
        # AuthError messages are safe by contract; omit image, dialogue and credentials.
        logger.warning("Reader vision rejected image (%dx%d): %s", image.width, image.height, exc)
        return JSONResponse({"detail": exc.public()}, status_code=exc.status,
                            headers={"Cache-Control": "no-store"})
    if cache_profile() != fingerprint or auth.model_selection_version() != selection_version:
        raise HTTPException(status_code=409, detail="Reader settings changed during translation; scan again")
    return {"image_width": image.width, "image_height": image.height,
            "regions": dialogue, "skipped": getattr(dialogue, "skipped", 0),
            "provider": provider_name(), "model": model,
            "reader_mode": "vision-first", "profile": fingerprint}

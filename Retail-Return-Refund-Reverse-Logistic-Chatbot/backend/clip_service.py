import sys
import json
import io
import urllib.request
from typing import Any
from PIL import Image
import torch
from transformers import CLIPProcessor, CLIPModel

MODEL_NAME = "openai/clip-vit-base-patch32"
device = "cuda" if torch.cuda.is_available() else "cpu"

try:
    model = CLIPModel.from_pretrained(MODEL_NAME).to(device)
    processor: Any = CLIPProcessor.from_pretrained(MODEL_NAME)
    model.eval()
except Exception as e:
    sys.stderr.write(f"Failed to load CLIP model: {e}\n")
    sys.exit(1)

def load_image(img_input):
    if img_input.startswith("http://") or img_input.startswith("https://"):
        req = urllib.request.Request(img_input, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=10) as response:
            return Image.open(io.BytesIO(response.read())).convert("RGB")
    else:
        return Image.open(img_input).convert("RGB")

def compute_similarity(img1_url, img2_url):
    image1 = load_image(img1_url)
    image2 = load_image(img2_url)
    inputs = processor(images=[image1, image2], return_tensors="pt").to(device)
    with torch.no_grad():
        image_features = model.get_image_features(**inputs)
        image_features = image_features / image_features.norm(dim=-1, keepdim=True)
        similarity = torch.nn.functional.cosine_similarity(image_features[0:1], image_features[1:2]).item()
    return float(similarity)

def zero_shot_defect_check(img_url, defect_prompts, pristine_prompts):
    image = load_image(img_url)
    prompts = defect_prompts + pristine_prompts
    inputs = processor(text=prompts, images=image, return_tensors="pt", padding=True).to(device)
    with torch.no_grad():
        outputs = model(**inputs)
        probs = outputs.logits_per_image.softmax(dim=1)[0]
    
    defect_prob = float(probs[:len(defect_prompts)].sum().item())
    pristine_prob = float(probs[len(defect_prompts):].sum().item())
    return {
        "defect_score": defect_prob,
        "pristine_score": pristine_prob,
        "has_defect": defect_prob > pristine_prob
    }

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        data = json.loads(line)
        action = data.get("action")
        req_id = data.get("id")

        if action == "similarity":
            sim = compute_similarity(data["image1"], data["image2"])
            print(json.dumps({"id": req_id, "success": True, "similarity": sim}), flush=True)

        elif action == "defect_check":
            defect_prompts = data.get("defect_prompts", ["a photo of a broken, cracked, damaged or scratched product"])
            pristine_prompts = data.get("pristine_prompts", ["a photo of a brand new, pristine, undamaged product"])
            res = zero_shot_defect_check(data["image"], defect_prompts, pristine_prompts)
            print(json.dumps({"id": req_id, "success": True, "result": res}), flush=True)

        elif action == "ping":
            print(json.dumps({"id": req_id, "success": True, "pong": True}), flush=True)

        else:
            print(json.dumps({"id": req_id, "success": False, "error": f"Unknown action: {action}"}), flush=True)

    except Exception as e:
        print(json.dumps({"id": data.get("id") if 'data' in locals() else None, "success": False, "error": str(e)}), flush=True)

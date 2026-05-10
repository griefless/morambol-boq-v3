# Morambol Supplies — BOQ Price Intelligence System (v3)

Professional tender pricing engine for South African BOQs. Supports **PDF, Excel, CSV**. Handles retail materials, labour rates, measurement trades (mesh/fencing), and custom fabrication with audit-ready confidence scoring.

## ✨ Key Upgrades
- ✅ Full PDF parsing support (client-side, no backend deps)
- ✅ Smart item classifier (Retail / Labour / Measurement / Fabrication)
- ✅ Auto unit normalization (e.g., roll-to-metre for fencing)
- ✅ SA trade rate fallbacks (CIDB-aligned daily rates)
- ✅ Confidence badges & audit notes per line item
- ✅ 15% VAT, CIDB/SANS compliance context, ZA-scoped searches

## 🚀 Setup & Deployment

### 1. Get API Keys
- **Serper API**: https://serper.dev (free 2,500 searches/month)
- **FlareSolverr** (optional but recommended): Deploy free tier on Render or run locally:
  ```bash
  docker run -d --name flaresolverr -p 8191:8191 ghcr.io/flaresolverr/flaresolverr:latest
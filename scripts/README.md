# Impressão 3D (`scripts/print3d.py`)

Converte o JSON exportado pelo comando `export` do `Origami-Point-Flat-Folding-SAT` (`plot/export/<nome>.fold.json`) em malhas prontas para impressão 3D (**STL binário**, **STL ASCII** ou **OBJ**), em **Python 3 puro** (sem dependências externas).

## Pipeline completo (`.in` -> `.fold.json` -> `.stl`)

1. Gere o JSON dobrado usando o solver (`bin/main`):

```bash
printf 'insert g test_files/graph.in\nintersections g gx\nextend gx gfull\nintersections gfull gre\nfold_test gre 200\nexport gre\nquit\n' | ./bin/main
```

2. Converta o JSON em STL:

```bash
# Opção A (padrão): relevo em camadas do estado dobrado
python3 scripts/print3d.py plot/export/gre.fold.json

# Opção A com paredes de dobra conectando camadas adjacentes em um único sólido
python3 scripts/print3d.py plot/export/gre.fold.json --connect-hinges

# Opção B: placa planificada com vincos M (mais altos) e V (mais baixos) em relevo
python3 scripts/print3d.py plot/export/gre.fold.json --mode plate
```

Por padrão, a saída é gravada ao lado do JSON de entrada (ex.: `plot/export/gre.stl` ou `plot/export/gre_plate.stl`).

## Opções principais

| Opção | Padrão | Descrição |
|---|---|---|
| `-o, --output` | `<stem>.stl` | Caminho do arquivo de saída |
| `--mode` | `folded` | `folded` (relevo dobrado, Opção A) ou `plate` (placa de vincos, Opção B) |
| `--format` | `binary` | `binary` (STL binário), `ascii` (STL ASCII) ou `obj` (Wavefront OBJ) |
| `--size` | `100.0` | Maior dimensão XY desejada em mm |
| `--allow-unfoldable` | `false` | Permite exportar `folded` mesmo com `foldable=false` (diagnóstico) |

### Modo `folded` (Opção A)
- `--layer-thickness` (padrão `0.4` mm): espessura de cada camada/face em Z.
- `--layer-gap` (padrão `0.0` mm): folga vertical extra entre camadas consecutivas.
- `--connect-hinges`: conecta camadas adjacentes ao longo dos vincos compartilhados com **dobras semicirculares externas (arcos em C/D)** no lado exterior de cada dobra, contornando camadas intermediárias sem interseção, como papel dobrado de verdade.
- `--bend-segments` (padrão `10`): subdivisões angulares de cada arco semicircular de dobra.
- `--hinge-width` (padrão `0.8` mm): largura fallback (defina `0` para desativar conectores).

### Modo `plate` (Opção B)
- `--base-thickness` (padrão `2.0` mm): espessura da placa base.
- `--crease-width` (padrão `1.2` mm): largura dos relevos dos vincos.
- `--mountain-height` (padrão `1.2` mm): altura dos vincos Mountain (`M`) acima da placa.
- `--valley-height` (padrão `0.6` mm): altura dos vincos Valley (`V`) acima da placa.

## Testes

```bash
python3 -m unittest discover -s tests -p "test_print3d.py" -v
```

Fixtures versionados em `tests/fixtures/`:
- `single_crease.fold.json` (2 faces empilhadas)
- `graph_pipeline.fold.json` (pipeline de `test_files/graph.in`, 24 faces, 32 vincos)

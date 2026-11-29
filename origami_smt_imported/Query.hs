module Main where

import Control.Exception (SomeException, catch, evaluate)
import Data.Char (isSpace)
import qualified Data.List as List
import qualified Data.Map as Map
import qualified Data.Set as Set
import Numeric (showFFloat)
import System.Environment (getArgs)
import System.Exit (exitFailure, exitSuccess)
import System.IO (hPutStrLn, stderr)
import System.Process (readProcessWithExitCode)

import Eval
import Parser
import State

-- Strip ASSERT clauses before evaluating so assertion-only distance helpers
-- never leak into constructionClauses.
stripAssertions :: Parser.Program -> Parser.Program
stripAssertions (Parser.PROGRAM vds vdefs decls constrs _asserts) =
    Parser.PROGRAM vds vdefs decls constrs []

-- Translate normalized State.Expr into SMT-LIB2.
smtExpr :: Expr -> String
smtExpr (VAR v) = v
smtExpr (OP str e1 e2) = "(" ++ str ++ " " ++ smtExpr e1 ++ " " ++ smtExpr e2 ++ ")"
smtExpr (CONST' (x, y)) = "(/ " ++ showSmtInt x ++ " " ++ showSmtInt y ++ ")"
smtExpr (NEG e) = "(not " ++ smtExpr e ++ ")"
smtExpr (BOOL True) = "true"
smtExpr (BOOL False) = "false"
smtExpr (ASSIGNS []) = "true"
smtExpr (ASSIGNS [a]) = smtAssign a
smtExpr (ASSIGNS xs) = "(and " ++ unwords (map smtAssign xs) ++ ")"
smtExpr other = error $ "unnormalized expression in Query: " ++ show other

smtAssign :: (Variable, Expr) -> String
smtAssign (v, e) = "(= " ++ v ++ " " ++ smtExpr e ++ ")"

showSmtInt :: Integer -> String
showSmtInt x
    | x >= 0    = show x
    | otherwise = "(- " ++ show (abs x) ++ ")"

dedup :: Ord a => [a] -> [a]
dedup = go Set.empty
  where
    go _ [] = []
    go seen (x:xs)
        | Set.member x seen = go seen xs
        | otherwise         = x : go (Set.insert x seen) xs

collectQueryVars :: State.Transform -> [Variable]
collectQueryVars t = dedup (lineVars ++ pointVars)
  where
    lineVars = concatMap (\(x1, y1, x2, y2) -> [x1, y1, x2, y2]) (Map.elems (State.lineMap t))
    pointVars = concatMap (\(x, y) -> [x, y]) (Map.elems (State.pointMap t))

buildSmtQuery :: State.Transform -> [Variable] -> String
buildSmtQuery t qVars = unlines $
    [ "(set-option :pp.decimal true)"
    , "(set-option :pp.decimal_precision 15)"
    , "(set-logic QF_NRA)"
    ]
    ++ map (\v -> "(declare-const " ++ v ++ " Real)") (dedup (reverse (State.varNameList t)))
    ++ map (\c -> "(assert " ++ smtExpr c ++ ")") (reverse (State.constructionClauses t))
    ++ ["(check-sat-using (or-else (try-for (then simplify propagate-values solve-eqs simplify qfnra-nlsat) 8000) (then simplify propagate-values solve-eqs simplify smt) qfnra))"]
    ++ (if null qVars then [] else ["(get-value (" ++ unwords qVars ++ "))"])

-- Minimal S-expression parser for Z3 (get-value ...) output.
data SExpr = SAtom String | SList [SExpr]
    deriving (Show)

tokenize :: String -> [String]
tokenize [] = []
tokenize (c:cs)
    | isSpace c = tokenize cs
    | c == '('  = "(" : tokenize cs
    | c == ')'  = ")" : tokenize cs
    | c == '"'  = let (str, rest) = span (/= '"') cs
                  in ('"' : str ++ "\"") : tokenize (drop 1 rest)
    | otherwise = let (tok, rest) = break (\ch -> isSpace ch || ch == '(' || ch == ')') (c:cs)
                  in tok : tokenize rest

parseSExpr :: [String] -> Either String (SExpr, [String])
parseSExpr [] = Left "unexpected EOF while parsing S-expression"
parseSExpr ("(":ts) = parseList [] ts
  where
    parseList acc [] = Left "unclosed '(' in S-expression"
    parseList acc (")":rest) = Right (SList (reverse acc), rest)
    parseList acc rest = do
        (item, rest') <- parseSExpr rest
        parseList (item : acc) rest'
parseSExpr (")":_) = Left "unexpected ')' in S-expression"
parseSExpr (t:ts) = Right (SAtom t, ts)

evalRealSExpr :: SExpr -> Either String Double
evalRealSExpr (SAtom s) = parseNum s
evalRealSExpr (SList [SAtom "-", x]) = negate <$> evalRealSExpr x
evalRealSExpr (SList [SAtom "/", a, b]) = do
    va <- evalRealSExpr a
    vb <- evalRealSExpr b
    if vb == 0
        then Left "division by zero in Z3 model value"
        else Right (va / vb)
evalRealSExpr other = Left $ "unsupported Z3 value expression: " ++ show other

parseNum :: String -> Either String Double
parseNum raw =
    let cleaned = filter (/= '?') raw
    in case reads cleaned :: [(Double, String)] of
        [(v, "")] -> Right v
        _         -> Left $ "cannot parse numeric value: " ++ raw

parseGetValue :: String -> Either String (Map.Map String Double)
parseGetValue txt = do
    (sexpr, _) <- parseSExpr (tokenize txt)
    case sexpr of
        SList pairs -> Map.fromList <$> mapM parsePair pairs
        _           -> Left "expected list from Z3 get-value"
  where
    parsePair (SList [SAtom name, valExpr]) = do
        val <- evalRealSExpr valExpr
        return (name, val)
    parsePair other = Left $ "unexpected get-value entry: " ++ show other

fmtDouble :: Double -> String
fmtDouble x =
    let v = if abs x < 1e-15 then 0.0 else x
    in showFFloat (Just 12) v ""

runQuery :: String -> IO Bool
runQuery rawInput = do
    let normalized = if null rawInput || last rawInput /= '\n'
                     then rawInput ++ "\n"
                     else rawInput
    let prog = stripAssertions (Parser.parseProgram normalized)
    t <- evaluate (State.execTransform (Eval.computeTransform prog))
    let qVars = collectQueryVars t
    let smtInput = buildSmtQuery t qVars
    (_code, out, err) <- readProcessWithExitCode "z3" ["-in", "-T:20"] smtInput
    let ls = dropWhile (all isSpace) (lines out)
    case ls of
        ("sat" : rest) -> do
            modelMap <- if null qVars
                then return (Right Map.empty)
                else return (parseGetValue (unlines rest))
            case modelMap of
                Left msg -> do
                    hPutStrLn stderr ("Model parse error: " ++ msg)
                    putStrLn "ERROR"
                    return False
                Right m -> do
                    let orderedLines = reverse (State.lineList t)
                    mapM_ (printLine m (State.lineMap t)) orderedLines
                    mapM_ (printPoint m) (Map.toList (State.pointMap t))
                    return True
        ("unsat" : _) -> do
            putStrLn "UNSAT"
            return False
        ("timeout" : _) -> do
            hPutStrLn stderr "Z3 returned timeout"
            putStrLn "TIMEOUT"
            return False
        ("unknown" : _) -> do
            hPutStrLn stderr "Z3 returned unknown (possibly timeout)"
            putStrLn "TIMEOUT"
            return False
        _ -> do
            hPutStrLn stderr ("Unexpected Z3 output: " ++ out ++ " " ++ err)
            putStrLn "ERROR"
            return False

printLine :: Map.Map String Double -> Map.Map String (Variable, Variable, Variable, Variable) -> String -> IO ()
printLine model lMap name =
    case Map.lookup name lMap of
        Nothing -> return ()
        Just (x1, y1, x2, y2) ->
            case (Map.lookup x1 model, Map.lookup y1 model, Map.lookup x2 model, Map.lookup y2 model) of
                (Just vx1, Just vy1, Just vx2, Just vy2) ->
                    putStrLn $ unwords ["LINE", name, fmtDouble vx1, fmtDouble vy1, fmtDouble vx2, fmtDouble vy2]
                _ -> hPutStrLn stderr ("Missing line variables in model for: " ++ name)

printPoint :: Map.Map String Double -> (String, (Variable, Variable)) -> IO ()
printPoint model (name, (x, y)) =
    case (Map.lookup x model, Map.lookup y model) of
        (Just vx, Just vy) ->
            putStrLn $ unwords ["POINT", name, fmtDouble vx, fmtDouble vy]
        _ -> return ()

main :: IO ()
main = do
    args <- getArgs
    content <- case args of
        ["-"]      -> getContents
        [filePath] -> readFile filePath
        _          -> do
            hPutStrLn stderr "Usage: origami-query <input.ori | ->"
            exitFailure
    ok <- runQuery content `catch` \(e :: SomeException) -> do
        hPutStrLn stderr ("Query error: " ++ show e)
        putStrLn "UNSAT"
        return False
    if ok then exitSuccess else exitFailure

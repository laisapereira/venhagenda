import { ReactNode } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import Booking        from './pages/Booking'
import Admin          from './pages/Admin'
import Services       from './pages/Services'
import Login          from './pages/Login'
import Setup          from './pages/Setup'
import MyAppointments from './pages/MyAppointments'
import Landing        from './pages/Landing'
import ForgotPassword from './pages/ForgotPassword'
import Pay            from './pages/Pay'

function PrivateRoute({ children }: { children: ReactNode }) {
  const token = localStorage.getItem('token')
  if (!token) {
    // Link do WhatsApp (ex: ?appt=…) volta pro mesmo lugar depois do login
    try { sessionStorage.setItem('afterLogin', window.location.pathname + window.location.search) } catch { /* sem storage */ }
    return <Navigate to="/login" replace />
  }
  return <>{children}</>
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        {/* Página pública de agendamento */}
        <Route path="/book/:slug"          element={<Booking />} />
        <Route path="/meus-agendamentos" element={<MyAppointments />} />
        <Route path="/pagar/:id"          element={<Pay />} />

        {/* Setup global — criação de novo estúdio */}
        <Route path="/setup" element={<Setup />} />
        <Route path="/login" element={<Login />} />
        <Route path="/esqueci-senha" element={<ForgotPassword />} />

        {/* Área admin — cada estúdio tem seu próprio slug */}
        <Route path="/:slug/admin"          element={<PrivateRoute><Admin /></PrivateRoute>} />
        <Route path="/:slug/admin/services" element={<PrivateRoute><Services /></PrivateRoute>} />

        {/* Landing pública */}
        <Route path="/" element={<Landing />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
